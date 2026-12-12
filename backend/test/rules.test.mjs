import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePath, collectionKind, canReadDoc, canWriteDoc, canReadSheets, canWriteSheets, matchesWhere, deepMerge, normalizeTeams, auditChanges, canBeAssigned, videoOwners, ownersToCheck, scheduleOwner, validSchedule, validTraining } from '../src/rules.js';

const admin = { id: 'u_admin', role: 'admin', teams: [], active: true };
const manager = { id: 'u_manager', role: 'manager', teams: ['design'], active: true };
const designer = { id: 'u_d', role: 'member', teams: ['design'], active: true };
const editor = { id: 'u_m', role: 'member', teams: ['media'], active: true };
const recruiter = { id: 'u_h', role: 'member', teams: ['hr'], active: true };
const hrManager = { id: 'u_hm', role: 'manager', teams: ['hr'], active: true };
const events = { id: 'u_e', role: 'member', teams: ['events'], active: true };
const nobody = { id: 'u_n', role: 'member', teams: [], active: true };
const K = collectionKind;

test('paths: only known shapes are accepted', () => {
  assert.equal(parsePath('videos/abc').collection, 'videos');
  assert.equal(parsePath('time/u_1/days/2026-10-07').collection, 'time/u_1/days');
  assert.equal(parsePath('videos'), null);
  assert.equal(parsePath('videos/../users'), null);
  assert.equal(parsePath('videos/a b'), null);
  assert.equal(K('users'), null);
  assert.equal(K('time/u_1/secret'), null);
  assert.deepEqual(K('time/u_1/days'), { kind: 'time', owner: 'u_1' });
});

test('tasks are visible only to their team', () => {
  const web = { team: 'web' }, video = {}, design = { team: 'design' };
  assert.equal(canReadDoc(designer, K('videos'), 'a', design), true);
  assert.equal(canReadDoc(designer, K('videos'), 'a', web), false);
  assert.equal(canReadDoc(designer, K('videos'), 'a', video), false);
  assert.equal(canReadDoc(editor, K('videos'), 'a', video), true);
  assert.equal(canReadDoc(recruiter, K('videos'), 'a', video), false);
  assert.equal(canReadDoc(admin, K('videos'), 'a', web), true);
  assert.equal(canReadDoc(manager, K('videos'), 'a', design), true);
  assert.equal(canReadDoc(manager, K('videos'), 'a', web), false);
});

test('shared tasks support participants from different teams', () => {
  const task = { participants: ['u_d', 'u_m', 'u_h'] };
  assert.equal(canReadDoc(designer, K('tasks'), 't', task), true);
  assert.equal(canReadDoc(editor, K('tasks'), 't', task), true);
  assert.equal(canReadDoc(recruiter, K('tasks'), 't', task), true);
  assert.equal(canWriteDoc(designer, K('tasks'), 't', task, task), true);
  assert.equal(canWriteDoc(recruiter, K('tasks'), 't', task, task), true);
  assert.equal(canReadDoc(nobody, K('tasks'), 't', task), false);
});

test('personal tasks and manager assignments stay with their creator or assignee', () => {
  const personal = { participants: ['u_d'], createdBy: 'u_d' };
  const assigned = { participants: ['u_d'], createdBy: 'u_manager' };
  assert.equal(canReadDoc(designer, K('tasks'), 't', personal), true);
  assert.equal(canWriteDoc(designer, K('tasks'), 't', personal, personal), true);
  assert.equal(canReadDoc(manager, K('tasks'), 't', assigned), true);
  assert.equal(canWriteDoc(manager, K('tasks'), 't', assigned, assigned), true);
  assert.equal(canReadDoc(editor, K('tasks'), 't', personal), false);
});

test('founders see everything; managers stay team-scoped', () => {
  assert.equal(canReadDoc({ ...admin, role: 'founder' }, K('clients'), 'a', {}), true);
  assert.equal(canReadDoc(manager, K('clients'), 'a', { team: 'design' }), true);
  assert.equal(canWriteDoc(manager, K('depts'), 'u_d', null, { teams: ['hr'] }), false);
});

test('a member cannot move a task into or out of a team they are not in', () => {
  assert.equal(canWriteDoc(designer, K('videos'), 'a', { team: 'design' }, { team: 'design' }), true);
  assert.equal(canWriteDoc(designer, K('videos'), 'a', { team: 'design' }, { team: 'web' }), false);
  assert.equal(canWriteDoc(designer, K('videos'), 'a', { team: 'web' }, { team: 'design' }), false);
  assert.equal(canWriteDoc(designer, K('videos'), 'a', null, { team: 'media' }), false);
  assert.equal(canWriteDoc(designer, K('videos'), 'a', { team: 'web' }, null), false);
});

test('time entries are private; managers read everything', () => {
  assert.equal(canReadDoc(editor, K('time/u_m/days'), '2026-10-07', {}), true);
  assert.equal(canReadDoc(editor, K('time/u_d/days'), '2026-10-07', {}), false);
  assert.equal(canWriteDoc(editor, K('time/u_d/days'), '2026-10-07', null, {}), false);
  assert.equal(canReadDoc(admin, K('time/u_d/days'), '2026-10-07', {}), true);
  assert.equal(canWriteDoc(events, K('time/u_e/days'), '2026-10-07', null, {}), false);
  assert.equal(canWriteDoc(recruiter, K('time/u_h/days'), '2026-10-07', null, {}), false);
});

test('clients: only managers write; recruiters do not read', () => {
  assert.equal(canWriteDoc(editor, K('clients'), 'c', null, {}), false);
  assert.equal(canWriteDoc(admin, K('clients'), 'c', null, {}), true);
  assert.equal(canReadDoc(editor, K('clients'), 'c', {}), true);
  assert.equal(canReadDoc(recruiter, K('clients'), 'c', {}), false);
  assert.equal(canReadDoc(manager, K('clients'), 'c', { team: 'design' }), true);
  assert.equal(canReadDoc(manager, K('clients'), 'c', { team: 'web' }), false);
  assert.equal(canReadDoc(manager, K('clients'), 'c', { teams: ['media', 'design'] }), true);
  assert.equal(canWriteDoc(manager, K('clients'), 'c', { team: 'design' }, { team: 'design' }), true);
  assert.equal(canWriteDoc(manager, K('clients'), 'c', { team: 'web' }, { team: 'web' }), false);
});

test('access to teams: only a manager changes it, and never their own', () => {
  assert.equal(canWriteDoc(editor, K('depts'), 'u_m', null, { teams: ['hr'] }), false);
  assert.equal(canWriteDoc(editor, K('depts'), 'u_d', null, { teams: ['hr'] }), false);
  assert.equal(canWriteDoc(admin, K('depts'), 'u_d', null, { teams: ['hr'] }), true);
  assert.equal(canWriteDoc(admin, K('depts'), 'u_admin', null, { admin: false }), false);
});

test('a signed-in person with no team sees nothing but their own member row', () => {
  assert.equal(canReadDoc(nobody, K('videos'), 'a', {}), false);
  assert.equal(canReadDoc(nobody, K('clients'), 'a', {}), false);
  assert.equal(canReadDoc(nobody, K('members'), 'u_n', {}), true);
  assert.equal(canReadDoc(nobody, K('members'), 'u_m', {}), false);
  assert.equal(canReadDoc(nobody, K('tasks'), 't', { participants: ['u_n', 'u_m'] }), false);
  assert.equal(canWriteDoc(nobody, K('members'), 'u_n', null, {}), true);
  assert.equal(canWriteDoc(nobody, K('members'), 'u_m', null, {}), false);
  assert.equal(canReadSheets(nobody), false);
});

test('members stay inside the viewer team', () => {
  assert.equal(canReadDoc(designer, K('members'), 'u_d', { teams: ['design'] }), true);
  assert.equal(canReadDoc(designer, K('members'), 'u_m', { teams: ['media'] }), false);
});

test('recruitment sheets: only the hr team and managers', () => {
  assert.equal(canReadSheets(recruiter), true);
  assert.equal(canReadSheets(admin), true);
  assert.equal(canReadSheets(editor), false);
  assert.equal(canReadSheets({ ...recruiter, active: false }), false);
});

test('recruitment sheets: only founders and hr managers can write', () => {
  assert.equal(canWriteSheets(admin), true);
  assert.equal(canWriteSheets({ ...recruiter, role: 'manager' }), true);
  assert.equal(canWriteSheets(recruiter), false);
  assert.equal(canWriteSheets({ ...editor, role: 'manager' }), false);
});

test('recruitment client notes stay inside HR', () => {
  assert.equal(canReadDoc(recruiter, K('hrclients'), 'c', {}), true);
  assert.equal(canWriteDoc(recruiter, K('hrclients'), 'c', null, {}), false);
  assert.equal(canWriteDoc(hrManager, K('hrclients'), 'c', null, {}), true);
  assert.equal(canWriteDoc(admin, K('hrclients'), 'c', null, {}), true);
  assert.equal(canReadDoc(designer, K('hrclients'), 'c', {}), false);
});

test('shoots belong to the video team', () => {
  assert.equal(canReadDoc(editor, K('shoots'), 's', {}), true);
  assert.equal(canReadDoc(events, K('shoots'), 's', {}), false);
  assert.equal(canWriteDoc(designer, K('shoots'), 's', null, {}), false);
});

test('helpers', () => {
  assert.equal(matchesWhere({ date: '2026-10-07' }, [['date', '>=', '2026-10-01'], ['date', '<=', '2026-10-31']]), true);
  assert.equal(matchesWhere({ date: '2026-11-01' }, [['date', '<=', '2026-10-31']]), false);
  assert.equal(matchesWhere({}, [['date', 'like', 'x']]), false);
  assert.deepEqual(deepMerge({ a: { b: 1, c: 2 }, l: [1, 2] }, { a: { c: 3 }, l: [9] }), { a: { b: 1, c: 3 }, l: [9] });
  assert.deepEqual(normalizeTeams(['hr', 'root', 'media']), ['media', 'hr']);
  assert.deepEqual(normalizeTeams('hr'), []);
});


test('audit history records who changed what', () => {
  // нов запис за време в съществуващ ден: само той, не целият ден
  assert.deepEqual(auditChanges({ date: '2026-10-13', entries: { a: { s: 1 } } }, { date: '2026-10-13', entries: { a: { s: 1 }, b: { s: 2 } } }), { 'entries.b': ['', '{"s":2}'] });
  // изтриване: старите стойности се пазят
  assert.deepEqual(auditChanges({ title: 'Видео' }, null), { title: ['"Видео"', ''] });
  assert.deepEqual(auditChanges({ x: 1 }, { x: 1 }), {});
  assert.equal(auditChanges(null, { t: 'a'.repeat(900) }).t[1].length, 401);
});

test('assignee: team member or founder, never a stopped or teamless account', () => {
  assert.equal(canBeAssigned(editor, 'media'), true);
  assert.equal(canBeAssigned(editor, 'web'), false);
  assert.equal(canBeAssigned({ id: 'f', role: 'founder', teams: [], active: true }, 'web'), true);
  assert.equal(canBeAssigned({ id: 'n', role: 'member', teams: [], active: true }, 'media'), false);
  assert.equal(canBeAssigned({ ...editor, active: false }, 'media'), false);
  assert.equal(canBeAssigned(null, 'media'), false);
});

test('several owners: only newly added ones are checked', () => {
  assert.deepEqual(videoOwners({ who: 'a', helpers: ['b', 'a', 'c'] }), ['a', 'b', 'c']);
  assert.deepEqual(videoOwners({}), []);
  // нов запис: всички се проверяват
  assert.deepEqual(ownersToCheck({ who: 'a', helpers: ['b'] }, null), ['a', 'b']);
  // добавен е само c; стар запис без team се брои за media
  assert.deepEqual(ownersToCheck({ team: 'media', who: 'a', helpers: ['b', 'c'] }, { who: 'a', helpers: ['b'] }), ['c']);
  // смяна на отдел: проверяват се всички
  assert.deepEqual(ownersToCheck({ team: 'web', who: 'a' }, { team: 'media', who: 'a' }), ['a']);
});

test('social media team: own board, kept by normalizeTeams, closed to other teams', () => {
  const marketer = { id: 'u_s', role: 'member', teams: ['social'], active: true };
  assert.deepEqual(normalizeTeams(['social', 'root']), ['social']);
  assert.equal(canWriteDoc(marketer, K('videos'), 'a', null, { team: 'social' }), true);
  assert.equal(canReadDoc(marketer, K('videos'), 'a', { team: 'social' }), true);
  assert.equal(canReadDoc(designer, K('videos'), 'a', { team: 'social' }), false);
  assert.equal(canWriteDoc(marketer, K('videos'), 'a', null, { team: 'design' }), false);
});

test('weekly schedule: whole team reads, everyone writes only their own', () => {
  const mine = { owner: designer.id, week: '2026-11-16', days: {} };
  const id = `2026-11-16_${designer.id}`;
  assert.equal(scheduleOwner(id), designer.id);
  assert.equal(scheduleOwner('u_d'), '');
  assert.equal(canReadDoc(editor, K('schedules'), id, mine), true);
  assert.equal(canReadDoc(nobody, K('schedules'), id, mine), false);
  assert.equal(canWriteDoc(designer, K('schedules'), id, null, mine), true);
  assert.equal(canWriteDoc(editor, K('schedules'), id, mine, { ...mine, owner: editor.id }), false);
  assert.equal(canWriteDoc(editor, K('schedules'), `2026-11-16_${editor.id}`, null, mine), false);
  assert.equal(canWriteDoc(nobody, K('schedules'), `2026-11-16_${nobody.id}`, null, { owner: nobody.id }), false);
  assert.equal(canWriteDoc(manager, K('schedules'), id, mine, mine), false);
});

test('weekly schedule: busy slots, minutes and goal are validated', () => {
  const id = 'u_d'.replace(/^/, '2026-11-16_');
  const base = { owner: 'u_d', week: '2026-11-16', note: '' };
  assert.equal(validSchedule(id, { ...base, days: { thu: { from: '09:00', to: '18:00', busy: [{ from: '12:00', to: '13:00' }] }, sat: { from: '20:15', to: '' } }, goal: 20, goalWhat: 'часа', goalPrev: 15 }), true);
  assert.equal(validSchedule(id, { ...base, goalNote: 'x'.repeat(501) }), false);
  assert.equal(validSchedule(id, { ...base, days: { thu: { from: '09:00', to: '18:00', busy: [{ from: '13:00', to: '12:00' }] } } }), false);
  assert.equal(validSchedule(id, { ...base, days: { thu: { from: '25:00', to: '' } } }), false);
  assert.equal(validSchedule(id, { ...base, days: { xyz: {} } }), false);
  assert.equal(validSchedule(id, { ...base, days: {}, goal: -1 }), false);
  assert.equal(validSchedule(id, { ...base, days: {}, goal: '20' }), false);
  assert.equal(validSchedule(id, { ...base, owner: 'u_x', days: {} }), false);
});

test('trainings: team reads, manager edits, member marks only self', () => {
  const mat = { kind: 'material', team: 'design', title: 'Figma основи', link: 'https://x', people: [] };
  const ses = { kind: 'session', team: 'design', title: 'Среща', date: '2026-12-01', start: '10:00', end: '11:00', people: ['u_other'] };
  assert.equal(validTraining(mat), true);
  assert.equal(validTraining(ses), true);
  assert.equal(validTraining({ ...ses, date: '' }), false);
  assert.equal(validTraining({ ...mat, team: 'nope' }), false);
  assert.equal(validTraining({ ...mat, title: ' ' }), false);
  assert.equal(canReadDoc(designer, K('trainings'), 't', mat), true);
  assert.equal(canReadDoc(editor, K('trainings'), 't', mat), false);
  assert.equal(canWriteDoc(manager, K('trainings'), 't', null, mat), true);
  assert.equal(canWriteDoc(manager, K('trainings'), 't', null, { ...mat, team: 'web' }), false);
  assert.equal(canWriteDoc(designer, K('trainings'), 't', null, mat), false);
  assert.equal(canWriteDoc(designer, K('trainings'), 't', ses, { ...ses, people: ['u_other', 'u_d'] }), true);
  assert.equal(canWriteDoc(designer, K('trainings'), 't', ses, { ...ses, people: [] }), false);
  assert.equal(canWriteDoc(designer, K('trainings'), 't', ses, { ...ses, people: ['u_other', 'u_d'], title: 'X' }), false);
  assert.equal(canWriteDoc(designer, K('trainings'), 't', ses, null), false);
  assert.equal(canWriteDoc(editor, K('trainings'), 't', ses, { ...ses, people: ['u_other', 'u_m'] }), false);
  assert.equal(canWriteDoc(admin, K('trainings'), 't', null, { ...mat, team: 'web' }), true);
});

test('builder pages: any team member reads and writes, outsiders do not', async () => {
  const { validPage } = await import('../src/rules.js');
  const page = { name: 'Събитие', sections: [] };
  assert.equal(canReadDoc(designer, K('pages'), 'p1', page), true);
  assert.equal(canWriteDoc(editor, K('pages'), 'p1', page, page), true);
  assert.equal(canReadDoc(nobody, K('pages'), 'p1', page), false);
  assert.equal(canWriteDoc(nobody, K('pages'), 'p1', null, page), false);
  assert.equal(validPage(page), true);
  assert.equal(validPage({ name: '', sections: [] }), false);
  assert.equal(validPage({ name: 'x', sections: 'no' }), false);
  assert.equal(validPage({ name: 'x', sections: [], domain: 'event.sofiasummit.bg' }), true);
  assert.equal(validPage({ name: 'x', sections: [], domain: 'bad domain/' }), false);
});

test('builder publish address: our subdomain or client domain', async () => {
  const { siteDomain } = await import('../src/rules.js');
  const B = 'sofiasummit.bg';
  assert.deepEqual(siteDomain('konferencia', B), { domain: 'konferencia.sofiasummit.bg', own: false });
  assert.deepEqual(siteDomain('Konferencia.SofiaSummit.bg', B), { domain: 'konferencia.sofiasummit.bg', own: false });
  assert.deepEqual(siteDomain('https://www.klient.bg/', B), { domain: 'www.klient.bg', own: true });
  assert.equal(siteDomain('www', B), null);            // запазено
  assert.equal(siteDomain('sofiasummit.bg', B), null); // самият наш домейн
  assert.equal(siteDomain('a.b.sofiasummit.bg', B), null);
  assert.equal(siteDomain('bad domain', B), null);
  assert.equal(siteDomain('ime', ''), null);           // без наш домейн – само собствени
});
