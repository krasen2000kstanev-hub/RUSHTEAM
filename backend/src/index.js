import { verifyGoogleIdToken, signSession, verifySession } from './auth.js';
import { ALL_TEAMS, parsePath, collectionKind, normalizeTeams, canReadDoc, canWriteDoc, canReadSheets, canWriteSheets, matchesWhere, deepMerge, isFounder, auditChanges, canBeAssigned, ownersToCheck, videoTeam, validSchedule, validTraining, validPage, siteDomain } from './rules.js';
import { appendSheetRow, readHrSummary } from './sheets.js';
import { createUser, deleteDoc, findUser, getDoc, getUser, listAudit, listDocs, listUsers, putAudit, putDoc, updateUser } from './store.js';
import { enqueueNotification } from './notify.js';
import { uploadSite, requestCert, certState, createDistribution } from './sites.js';
import { handleMcp } from './mcp.js';
import { createHash, randomBytes } from 'node:crypto';

const MAX_BODY_BYTES = 256 * 1024;
const MAX_SYNC_QUERIES = 80;
class HttpError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
const env = () => process.env;
// Главната таблица на „Подбор“ (листове „Достъп до Бази“ и „Обяви“). Сменя се от „⚙ Таблици“.
const HR_MASTER = '1mzKA-mzzmQqNzb5glSvcDXdWXb9rTzr4ZwL4r7RMnzY';
let hrCache = null;
const defaultHrSheets = () => { const ids = String(env().HR_SHEET_IDS || '').split(',').map((v) => v.trim()).filter(Boolean); return { master: ids[4] || HR_MASTER, track: ids[0] || '', req: ids[1] || '', ads: ids[2] || '', tasks: ids[3] || '' }; };
async function hrSheets() { return { ...defaultHrSheets(), ...(await getDoc(env(), 'settings', 'hrSheets'))?.data }; }
const sheetId = (value) => { const text = String(value || '').trim(); const match = text.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]{20,120})/); return (match ? match[1] : text).match(/^[A-Za-z0-9_-]{20,120}$/)?.[0] || ''; };
const plainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const keyHash = (key) => createHash('sha256').update(String(key)).digest('hex');
const publicUser = (user) => ({ id: user.id, email: user.email, name: user.name, picture: user.picture, role: user.role, teams: user.teams });

function corsHeaders(request) {
  const origin = request.headers.get('origin') || '';
  const allowed = String(env().ALLOWED_ORIGINS || '').split(',').map((v) => v.trim()).filter(Boolean);
  const local = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin);
  const headers = { Vary: 'Origin' };
  if (origin && (allowed.includes(origin) || local)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Headers'] = 'Authorization, Content-Type';
    headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
    headers['Access-Control-Max-Age'] = '86400';
  }
  return headers;
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new HttpError(413, 'invalid_argument', 'Body too large');
  try { return text ? JSON.parse(text) : {}; } catch { throw new HttpError(400, 'invalid_argument', 'Invalid JSON'); }
}

function toUser(row) {
  if (!row) return null;
  return { id: row.id, email: row.email, name: row.name, picture: row.picture, role: row.role, memberRole: row.memberRole || '', teams: normalizeTeams(row.teams), active: row.active !== false };
}

async function currentUser(request) {
  const header = request.headers.get('authorization') || '';
  const cookie = request.headers.get('cookie')?.match(/(?:^|;\s*)team_hub_session=([^;]+)/)?.[1];
  const token = header.startsWith('Bearer ') ? header.slice(7) : cookie;
  const userId = await verifySession(token, env().SESSION_SECRET);
  if (!userId) return null;
  const user = toUser(await getUser(env(), userId));
  return user && user.active ? user : null;
}

async function requireUser(request) { const user = await currentUser(request); if (!user) throw new HttpError(401, 'not_granted', 'Sign in required'); return user; }

async function upsertUser({ sub, email, name, picture }) {
  const normalizedEmail = String(email).trim().toLowerCase();
  // Основателите са допълнение към AWS параметъра, за да не се загубят права
  // при deployment със стар/непълен ADMIN_EMAILS secret.
  const admins = new Set([
    ...String(env().ADMIN_EMAILS || '').split(',').map((v) => v.trim().toLowerCase()).filter(Boolean),
    'tsvetelin@pleggi.com',
  ]);
  const existing = await findUser(env(), sub, normalizedEmail); const now = new Date().toISOString();
  if (existing) {
    const role = admins.has(normalizedEmail) ? 'founder' : (existing.role === 'admin' ? 'founder' : existing.role);
    await updateUser(env(), existing.id, { googleSub: sub, email: normalizedEmail, name: name || existing.name, picture: picture || existing.picture, role, updatedAt: now });
    return toUser({ ...existing, googleSub: sub, email: normalizedEmail, name: name || existing.name, picture: picture || existing.picture, role });
  }
  const id = `u_${crypto.randomUUID().replace(/-/g, '').slice(0, 22)}`;
  const role = admins.has(normalizedEmail) ? 'founder' : 'member';
  const user = { id, googleSub: sub, email: normalizedEmail, name: name || normalizedEmail, picture: picture || '', role, teams: [], active: true, createdAt: now, updatedAt: now };
  await createUser(env(), user); return toUser(user);
}

async function listDepts(user) {
  return (await listUsers(env())).map(toUser).filter((row) => canReadDoc(user, { kind: 'depts' }, row.id, row)).map((row) => ({ id: row.id, data: { teams: row.teams, founder: isFounder(row), manager: row.role === 'manager' } }));
}

async function listCollection(user, collection, where) {
  const kind = collectionKind(collection); if (!kind) throw new HttpError(400, 'invalid_argument', 'Unknown collection');
  if (kind.kind === 'depts') return listDepts(user);
  if (kind.kind === 'members') return (await listUsers(env())).map(toUser).filter((row) => canReadDoc(user, kind, row.id, row)).map((row) => ({ id: row.id, data: { role: (row.memberRole || '') } })).filter((row) => matchesWhere(row.data, where));
  return (await listDocs(env(), collection)).filter((row) => canReadDoc(user, kind, row.id, row.data) && matchesWhere(row.data, where));
}

// Всяка промяна минава оттук, затова историята се пише тук. Грешка в историята не отменя вече направената промяна.
async function audit(actor, action, collection, id, oldData, newData) {
  try { await putAudit(env(), { actor: actor.id, actorName: actor.name || actor.email || '', action, collection, id, changes: JSON.stringify(auditChanges(oldData, newData)) }); } catch (error) { console.error('audit write failed', error); }
}

async function notify(event, actor) {
  await audit(actor, event.action, event.collection, event.id, event.oldData, event.newData);
  try { await enqueueNotification(env(), { ...event, actor: actor.id, actorName: actor.name }); } catch (error) { console.error('notification enqueue failed', error); }
}

async function writeDepts(user, id, body) {
  const target = await getUser(env(), id);
  if (!target) throw new HttpError(404, 'invalid_argument', 'Unknown user');
  if (!canWriteDoc(user, { kind: 'depts' }, id, target, body)) throw new HttpError(403, 'permission_denied', 'Not allowed');
  const fields = { updatedAt: new Date().toISOString() };
  if ('teams' in body) fields.teams = normalizeTeams(body.teams);
  if ('manager' in body) fields.role = body.manager ? 'manager' : 'member';
  if ('admin' in body) fields.role = body.admin ? 'manager' : 'member';
  await updateUser(env(), id, fields); await notify({ action: 'updated', collection: 'depts', id, oldData: { teams: target.teams, role: target.role }, newData: fields }, user);
}

async function handleDoc(request, user, url) {
  const parsed = parsePath(url.searchParams.get('path')); const kind = parsed && collectionKind(parsed.collection);
  if (!parsed || !kind) throw new HttpError(400, 'invalid_argument', 'Invalid path');
  const method = request.method;
  if (kind.kind === 'depts') {
    if (method === 'GET') { const found = (await listDepts(user)).find((row) => row.id === parsed.id); return found ? { exists: true, data: found.data } : { exists: false }; }
    if (method === 'PUT' || method === 'PATCH') { const body = await readJson(request); if (!plainObject(body)) throw new HttpError(400, 'invalid_argument', 'Body must be an object'); await writeDepts(user, parsed.id, body); return { ok: true }; }
    throw new HttpError(405, 'invalid_argument', 'Method not allowed');
  }
  if (kind.kind === 'members') {
    const target = await getUser(env(), parsed.id);
    if (method === 'GET') { if (!target || !canReadDoc(user, kind, parsed.id, target)) return { exists: false }; return { exists: true, data: { role: target.memberRole || '' } }; }
    if (method !== 'PUT' && method !== 'PATCH') throw new HttpError(405, 'invalid_argument', 'Method not allowed');
    const body = await readJson(request); if (!plainObject(body)) throw new HttpError(400, 'invalid_argument', 'Body must be an object');
    if (!target || !canWriteDoc(user, kind, parsed.id, target, body)) throw new HttpError(403, 'permission_denied', 'Not allowed');
    const nextRole = method === 'PATCH' ? deepMerge({ role: target.memberRole || '' }, body).role : body.role;
    await updateUser(env(), parsed.id, { memberRole: String(nextRole || '').slice(0, 40), updatedAt: new Date().toISOString() });
    await notify({ action: method === 'PUT' ? 'created' : 'updated', collection: 'members', id: parsed.id, oldData: { role: target.memberRole || '' }, newData: { role: nextRole } }, user);
    return { ok: true };
  }
  const existing = await getDoc(env(), parsed.collection, parsed.id);
  if (method === 'GET') { if (!existing || !canReadDoc(user, kind, parsed.id, existing.data)) return { exists: false }; return { exists: true, data: existing.data, version: existing.version }; }
  if (method === 'DELETE') {
    if (!existing) return { ok: true }; if (!canWriteDoc(user, kind, parsed.id, existing.data, null)) throw new HttpError(403, 'permission_denied', 'Not allowed');
    await deleteDoc(env(), parsed.collection, parsed.id); await notify({ action: 'deleted', collection: parsed.collection, id: parsed.id, oldData: existing.data }, user); return { ok: true };
  }
  if (method !== 'PUT' && method !== 'PATCH') throw new HttpError(405, 'invalid_argument', 'Method not allowed');
  const body = await readJson(request); if (!plainObject(body)) throw new HttpError(400, 'invalid_argument', 'Body must be an object');
  if (method === 'PATCH' && !existing) throw new HttpError(404, 'invalid_argument', 'Document does not exist');
  const next = method === 'PATCH' ? deepMerge(existing.data, body) : body;
  if (kind.kind === 'tasks') {
    const participants = Array.isArray(next.participants) ? [...new Set(next.participants.map((id) => String(id)))] : [];
    const canAssign = isFounder(user) || user.role === 'manager';
    if (!participants.length || participants.length > 20 || (!canAssign && !participants.includes(user.id))) throw new HttpError(403, 'permission_denied', 'Invalid task participants');
    if (canAssign) {
      const targets = await Promise.all(participants.filter((id) => id !== user.id).map((id) => getUser(env(), id)));
      if (targets.some((target) => !target || !target.active)) throw new HttpError(400, 'bad_assignee', 'Tasks can only be assigned to active users');
    }
    if (!existing && next.createdBy !== user.id) throw new HttpError(403, 'permission_denied', 'Only the creator can create this task');
    if (next.priority && !isFounder(user)) throw new HttpError(403, 'permission_denied', 'Only founders can create priority tasks');
    if (!String(next.title || '').trim() || String(next.title).length > 200 || String(next.description || '').length > 4000) throw new HttpError(400, 'invalid_argument', 'Invalid task details');
    next.participants = participants; next.title = String(next.title).trim(); next.description = String(next.description || '').trim(); next.due = String(next.due || '').trim();
    if (next.due && !/^\d{4}-\d{2}-\d{2}$/.test(next.due)) throw new HttpError(400, 'invalid_argument', 'Invalid task due date');
  }
  if (kind.kind === 'videos') {
    if (next.helpers !== undefined && (!Array.isArray(next.helpers) || next.helpers.length > 20)) throw new HttpError(400, 'invalid_argument', 'helpers must be a list of up to 20 people');
    for (const id of ownersToCheck(next, existing?.data)) {
      if (!canBeAssigned(toUser(await getUser(env(), id)), videoTeam(next))) throw new HttpError(400, 'bad_assignee', 'Video tasks can only be assigned to this team');
    }
  }
  if (kind.kind === 'schedules' && !validSchedule(parsed.id, next)) throw new HttpError(400, 'invalid_argument', 'Invalid schedule');
  if (kind.kind === 'pages' && !validPage(next)) throw new HttpError(400, 'invalid_argument', 'Invalid page');
  if (kind.kind === 'trainings' && !validTraining(next)) throw new HttpError(400, 'invalid_argument', 'Invalid training');
  if (!canWriteDoc(user, kind, parsed.id, existing?.data || null, next)) throw new HttpError(403, 'permission_denied', 'Not allowed');
  if (JSON.stringify(next).length > MAX_BODY_BYTES) throw new HttpError(413, 'document_too_large', 'Document too large');
  try {
    await putDoc(env(), parsed.collection, parsed.id, next, user.id, (existing?.version || 0) + 1);
  } catch (error) {
    if (error?.code === 'conflict') throw new HttpError(409, 'conflict', 'Записът е променен от друг потребител. Презаредете и опитайте отново.');
    throw error;
  }
  await notify({ action: method === 'PUT' ? 'created' : 'updated', collection: parsed.collection, id: parsed.id, oldData: existing?.data, newData: next, owner: kind.owner }, user);
  return { ok: true };
}

// Claude минава през същия път като сайта: права, проверки, история и известия.
async function callDoc(user, method, docPath, body) {
  const url = new URL(`https://local/api/doc?path=${encodeURIComponent(docPath)}`);
  return handleDoc(new Request(url, { method, body: body === undefined ? undefined : JSON.stringify(body) }), user, url);
}

// Публикуване от билдъра. POST {pageId, domain, html} качва; GET ?domain= само проверява докъде е собственият домейн.
// Един адрес = една страница: записът sites/<домейн> пази коя страница го държи (без изтриване тук).
async function publishSite(request, user, url) {
  if (!user.teams.length && !isFounder(user)) throw new HttpError(403, 'permission_denied', 'Not allowed');
  const post = request.method === 'POST'; const body = post ? await readJson(request) : {};
  const parsed = siteDomain(post ? body.domain : url.searchParams.get('domain'), env().SITES_DOMAIN);
  if (!parsed) throw new HttpError(400, 'invalid_argument', 'Невалиден или запазен адрес');
  const { domain, own } = parsed;
  if (!own && !env().SITES_DOMAIN) throw new HttpError(400, 'invalid_argument', 'Нашият домейн за сайтове още не е настроен');
  let site = (await getDoc(env(), 'sites', domain))?.data;
  if (post) {
    const pageId = String(body.pageId || ''); const html = String(body.html || '');
    if (!parsePath(`pages/${pageId}`) || !(await getDoc(env(), 'pages', pageId))) throw new HttpError(400, 'invalid_argument', 'Първо запази страницата');
    if (site && site.pageId !== pageId) throw new HttpError(409, 'conflict', 'Адресът вече се ползва от друга страница');
    if (!html.trim()) throw new HttpError(400, 'invalid_argument', 'Празна страница');
    await uploadSite(env(), domain, html);
    site = { ...site, pageId, own, publishedAt: new Date().toISOString(), publishedBy: user.id };
    await audit(user, 'published', 'sites', domain);
  } else if (!site) throw new HttpError(404, 'invalid_argument', 'Този адрес не е публикуван');
  const out = { domain, url: `https://${domain}/`, own, ready: !own, records: [] };
  if (own) {
    if (!site.certArn) site.certArn = await requestCert(domain);
    const cert = await certState(site.certArn);
    if (cert.status === 'ISSUED' && !site.distId) Object.assign(site, await createDistribution(env(), domain, site.certArn).then(({ id, target }) => ({ distId: id, target })));
    if (cert.record && cert.status !== 'ISSUED') out.records.push({ why: 'Проверка, че домейнът е ваш', ...cert.record });
    if (site.target) out.records.push({ why: 'Насочва домейна към сайта', name: domain, type: 'CNAME', value: site.target });
    out.ready = Boolean(site.distId); out.cert = cert.status;
  }
  await putDoc(env(), 'sites', domain, site, user.id, ((await getDoc(env(), 'sites', domain))?.version || 0) + 1);
  return out;
}

async function route(request) {
  const url = new URL(request.url); const path = url.pathname.replace(/\/+$/, '') || '/'; const method = request.method;
  if (path === '/api/health') return { ok: true, service: 'team-hub-api' };
  if (path === '/api/auth/google' && method === 'POST') { const body = await readJson(request); let claims; try { claims = await verifyGoogleIdToken(body.credential, env()); } catch (error) { throw new HttpError(401, 'not_granted', `Google sign-in failed: ${error.message}`); } const user = await upsertUser(claims); if (!user.active) throw new HttpError(403, 'not_granted', 'Account disabled'); await audit(user, 'login', 'session', user.id); return { token: await signSession(user.id, env().SESSION_SECRET), user: publicUser(user) }; }
  if (path === '/api/auth/test' && method === 'POST' && env().ALLOW_TEST_LOGIN === '1') { const body = await readJson(request); const email = String(body.email || '').trim().toLowerCase(); if (!/^[^@\s]+@example\.test$/.test(email)) throw new HttpError(400, 'invalid_argument', 'Test logins use @example.test'); const user = await upsertUser({ sub: `test:${email}`, email, name: body.name || email, picture: '' }); return { token: await signSession(user.id, env().SESSION_SECRET), user: publicUser(user) }; }
  // Claude търси OAuth тук; 404 му казва, че вход няма и ключът е в адреса. 401 би пуснал OAuth регистрация.
  if (path.startsWith('/.well-known/')) throw new HttpError(404, 'invalid_argument', 'Not found');
  // Връзка с Claude: личният ключ е в адреса (/mcp/<ключ>) или в Authorization. Пазим само отпечатъка му.
  const mcpPath = path.match(/^\/mcp(?:\/(th_[A-Za-z0-9_-]{20,80}))?$/);
  if (mcpPath) {
    if (method !== 'POST') throw new HttpError(405, 'invalid_argument', 'Use POST');
    const header = request.headers.get('authorization') || ''; const key = mcpPath[1] || (header.startsWith('Bearer th_') ? header.slice(7) : '');
    const owner = key && (await listUsers(env())).map((row) => ({ row, user: toUser(row) })).find(({ row, user }) => user.active && row.claudeKey && row.claudeKey === keyHash(key))?.user;
    if (!owner || !owner.teams.length && !isFounder(owner)) throw new HttpError(401, 'not_granted', 'Невалиден или спрян ключ за Claude');
    const deps = { user: owner, list: (collection, where) => listCollection(owner, collection, where), doc: (verb, docPath, body) => callDoc(owner, verb, docPath, body), users: async () => (await listUsers(env())).map(toUser).filter((row) => row.active && (isFounder(owner) || row.id === owner.id || row.teams.length > 0)).map((row) => ({ id: row.id, name: row.name })) };
    const body = await readJson(request);
    if (Array.isArray(body)) { const out = (await Promise.all(body.map((msg) => handleMcp(msg, deps)))).filter(Boolean); return out.length ? out : undefined; }
    return handleMcp(body, deps);
  }
  const user = await requireUser(request);
  if (path === '/api/claude-key' && method === 'GET') { const row = await getUser(env(), user.id); return { active: Boolean(row?.claudeKey), createdAt: row?.claudeKeyAt || '' }; }
  if (path === '/api/claude-key' && method === 'POST') { if (!user.teams.length && !isFounder(user)) throw new HttpError(403, 'permission_denied', 'Not allowed'); const key = `th_${randomBytes(24).toString('base64url')}`; const at = new Date().toISOString(); await updateUser(env(), user.id, { claudeKey: keyHash(key), claudeKeyAt: at }); await audit(user, 'created', 'claude-key', user.id); return { key, path: `/mcp/${key}`, createdAt: at }; }
  if (path === '/api/claude-key' && method === 'DELETE') { await updateUser(env(), user.id, { claudeKey: '', claudeKeyAt: '' }); await audit(user, 'deleted', 'claude-key', user.id); return { ok: true }; }
  if (path === '/api/me' && method === 'GET') return { user: publicUser(user) };
  if (path === '/api/sheets/config' && method === 'GET') { if (!canReadSheets(user)) throw new HttpError(403, 'not_in_manifest', 'Not allowed'); return { sheets: await hrSheets() }; }
  if (path === '/api/sheets/config' && method === 'PUT') { if (!canWriteSheets(user)) throw new HttpError(403, 'not_in_manifest', 'Not allowed'); const body = await readJson(request); if (!plainObject(body)) throw new HttpError(400, 'invalid_argument', 'Invalid sheet configuration'); const next = {}; for (const key of ['master', 'track', 'req', 'ads', 'tasks']) { const value = sheetId(body[key]); if (!value) throw new HttpError(400, 'invalid_argument', 'Invalid spreadsheet link'); next[key] = value; } const before = await hrSheets(); await putDoc(env(), 'settings', 'hrSheets', next, user.id); await audit(user, 'updated', 'settings', 'hrSheets', before, next); hrCache = null; return { sheets: next }; }
  // ponytail: кеш 5 мин. в топлата Lambda; „Обнови“ праща ?fresh=1.
  if (path === '/api/hr/summary' && method === 'GET') { if (!canReadSheets(user)) throw new HttpError(403, 'not_in_manifest', 'Not allowed'); if (!hrCache || hrCache.at < Date.now() - 300000 || url.searchParams.get('fresh')) { const { master } = await hrSheets(); try { hrCache = { at: Date.now(), companies: await readHrSummary(master, env()) }; } catch (error) { if (error.status === 403 || error.status === 404) throw new HttpError(502, 'tool_error', 'Master sheet is not shared with the service account'); throw new HttpError(502, 'server_unavailable', 'Google Sheets is unavailable'); } } return hrCache; }
  if (path === '/api/audit' && method === 'GET') { if (!isFounder(user)) throw new HttpError(403, 'not_in_manifest', 'Not allowed'); const month = url.searchParams.get('month') || ''; if (!/^\d{4}-\d{2}$/.test(month)) throw new HttpError(400, 'invalid_argument', 'Use month=YYYY-MM'); return { entries: (await listAudit(env(), month)).map(({ pk, sk, ...entry }) => entry) }; }
  if (path === '/api/users' && method === 'GET') { const rows = (await listUsers(env())).map(toUser).filter((row) => row.active); const visible = rows.filter((row) => isFounder(user) || row.id === user.id || row.teams.length > 0); return { users: visible.map((row) => ({ id: row.id, name: row.name, picture: row.picture, ...(isFounder(user) ? { email: row.email } : {}) })) }; }
  if (path === '/api/sync' && method === 'POST') { const body = await readJson(request); const queries = Array.isArray(body.queries) ? body.queries : []; if (queries.length > MAX_SYNC_QUERIES) throw new HttpError(400, 'resource_exhausted', 'Too many queries'); const results = []; for (const query of queries) { try { const docs = await listCollection(user, String(query.collection || ''), Array.isArray(query.where) ? query.where : []); const hash = createHash('sha1').update(JSON.stringify(docs)).digest('base64'); results.push(query.hash === hash ? { hash, same: true } : { docs, hash }); } catch (error) { results.push({ error: error.code || 'invalid_argument' }); } } return { results, user: publicUser(user) }; }
  if (path === '/api/doc') return handleDoc(request, user, url);
  if (path === '/api/sites' && (method === 'POST' || method === 'GET')) return publishSite(request, user, url);
  const sheetRow = path.match(/^\/api\/sheets\/([A-Za-z0-9_-]{5,120})\/rows$/);
  if (sheetRow && method === 'POST') { if (!canWriteSheets(user)) throw new HttpError(403, 'not_in_manifest', 'Not allowed'); const allowed = Object.values(await hrSheets()); if (!allowed.includes(sheetRow[1])) throw new HttpError(404, 'tool_error', 'Unknown sheet'); const body = await readJson(request); if (!plainObject(body)) throw new HttpError(400, 'invalid_argument', 'Row must be an object'); try { await appendSheetRow(sheetRow[1], body, env()); await audit(user, 'created', 'sheet-row', sheetRow[1], null, body); return { ok: true }; } catch (error) { if (error.status === 403 || error.status === 404) throw new HttpError(502, 'tool_error', 'Таблицата не позволява запис от сервизния акаунт'); throw new HttpError(502, 'server_unavailable', 'Google Sheets is unavailable'); } }
  throw new HttpError(404, 'invalid_argument', 'Not found');
}

function eventRequest(event) {
  const headers = new Headers(event.headers || {}); const method = event.requestContext?.http?.method || event.httpMethod || 'GET'; const rawBody = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString() : event.body || '';
  const query = event.rawQueryString ? `?${event.rawQueryString}` : '';
  return new Request(`https://${event.requestContext?.http?.domainName || 'localhost'}${event.rawPath || event.path || '/'}${query}`, { method, headers, body: ['GET', 'HEAD'].includes(method) ? undefined : rawBody });
}

export async function handler(event) {
  const request = event.requestContext ? eventRequest(event) : event; const cors = corsHeaders(request);
  if (request.method === 'OPTIONS') return { statusCode: 204, headers: cors, body: '' };
  try { const body = await route(request); if (body === undefined) return { statusCode: 202, headers: cors, body: '' }; return { statusCode: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...cors }, body: JSON.stringify(body) }; }
  catch (error) { if (error instanceof HttpError) return { statusCode: error.status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...cors }, body: JSON.stringify({ error: error.message, code: error.code }) }; console.error(error); return { statusCode: 500, headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors }, body: JSON.stringify({ error: 'Internal error', code: 'unavailable' }) }; }
}

export { ALL_TEAMS };

