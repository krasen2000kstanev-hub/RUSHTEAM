// Публикуване на сайтове от билдъра: файлът отива в S3 (папка = адресът), CloudFront го показва с https.
// Наши поддомейни: една обща CloudFront дистрибуция с *.<SITES_DOMAIN> (template.yaml).
// Собствен домейн: сертификат от ACM (us-east-1, DNS проверка) + отделна дистрибуция с OriginPath /<домейн>.
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { ACMClient, RequestCertificateCommand, DescribeCertificateCommand } from '@aws-sdk/client-acm';
import { CloudFrontClient, CreateDistributionCommand } from '@aws-sdk/client-cloudfront';

const s3 = new S3Client({});
const acm = new ACMClient({ region: 'us-east-1' }); // CloudFront приема сертификати само от us-east-1
const cf = new CloudFrontClient({ region: 'us-east-1' });
const CACHING_OPTIMIZED = '658327ea-f89d-4fab-a63d-7e88639e58f6'; // управлявана политика на AWS, спазва Cache-Control

export const uploadSite = (env, domain, html) => s3.send(new PutObjectCommand({
  Bucket: env.SITES_BUCKET, Key: `${domain}/index.html`, Body: html, ContentType: 'text/html; charset=utf-8', CacheControl: 'max-age=60',
}));

export async function requestCert(domain) {
  const out = await acm.send(new RequestCertificateCommand({ DomainName: domain, ValidationMethod: 'DNS', IdempotencyToken: domain.replace(/[^a-z0-9]/g, '').slice(0, 32) }));
  return out.CertificateArn;
}

export async function certState(arn) {
  const { Certificate: c } = await acm.send(new DescribeCertificateCommand({ CertificateArn: arn }));
  const r = c?.DomainValidationOptions?.[0]?.ResourceRecord;
  return { status: c?.Status || 'PENDING_VALIDATION', record: r ? { name: r.Name, type: r.Type, value: r.Value } : null };
}

export async function createDistribution(env, domain, certArn) {
  const originId = 'sites';
  const out = await cf.send(new CreateDistributionCommand({ DistributionConfig: {
    CallerReference: domain, Comment: `Builder: ${domain}`, Enabled: true, PriceClass: 'PriceClass_100', DefaultRootObject: 'index.html',
    Aliases: { Quantity: 1, Items: [domain] },
    Origins: { Quantity: 1, Items: [{ Id: originId, DomainName: `${env.SITES_BUCKET}.s3.${env.AWS_REGION}.amazonaws.com`, OriginPath: `/${domain}`,
      OriginAccessControlId: env.SITES_OAC_ID, S3OriginConfig: { OriginAccessIdentity: '' } }] },
    DefaultCacheBehavior: { TargetOriginId: originId, ViewerProtocolPolicy: 'redirect-to-https', CachePolicyId: CACHING_OPTIMIZED, Compress: true },
    ViewerCertificate: { ACMCertificateArn: certArn, SSLSupportMethod: 'sni-only', MinimumProtocolVersion: 'TLSv1.2_2021' },
  } }));
  return { id: out.Distribution.Id, target: out.Distribution.DomainName };
}
