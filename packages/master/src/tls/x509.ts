/**
 * Minimal X.509 v3 issuing for the master's internal CA (decision 44, task 260) on `node:crypto` only: EC P-256 keys,
 * ecdsa-with-SHA256 signatures, a CN-only name, basicConstraints, keyUsage, extKeyUsage, subjectAltName (DNS + IP) and
 * subject/authority key identifiers. Parsing and verification use `crypto.X509Certificate`.
 */
import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate, type KeyObject } from 'node:crypto';
import { isIP } from 'node:net';

// ── DER ──────────────────────────────────────────────────────────────────────────────────────────────────────────

function len(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag: number, body: Buffer) => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
const seq = (...items: Buffer[]) => tlv(0x30, Buffer.concat(items));
const set = (...items: Buffer[]) => tlv(0x31, Buffer.concat(items));
const ctx = (n: number, body: Buffer, constructed = true) => tlv((constructed ? 0xa0 : 0x80) | n, body);
const octets = (b: Buffer) => tlv(0x04, b);
const bool = (v: boolean) => tlv(0x01, Buffer.from([v ? 0xff : 0x00]));
const utf8 = (s: string) => tlv(0x0c, Buffer.from(s, 'utf8'));
const bits = (b: Buffer, unused = 0) => tlv(0x03, Buffer.concat([Buffer.from([unused]), b]));

function int(b: Buffer): Buffer {
  let v = b;
  while (v.length > 1 && v[0] === 0 && (v[1]! & 0x80) === 0) v = v.subarray(1);
  if (v[0]! & 0x80) v = Buffer.concat([Buffer.from([0]), v]);
  return tlv(0x02, v);
}

function oid(dotted: string): Buffer {
  const parts = dotted.split('.').map(Number);
  const out = [40 * parts[0]! + parts[1]!];
  for (const p of parts.slice(2)) {
    const stack = [p & 0x7f];
    for (let v = p >> 7; v > 0; v >>= 7) stack.unshift((v & 0x7f) | 0x80);
    out.push(...stack);
  }
  return tlv(0x06, Buffer.from(out));
}

/** UTCTime until 2049, GeneralizedTime after (RFC 5280 §4.1.2.5). */
function time(d: Date): Buffer {
  const iso = d.toISOString().replace(/[-:T]/g, '').slice(0, 14); // YYYYMMDDHHMMSS
  return d.getUTCFullYear() < 2050 ? tlv(0x17, Buffer.from(`${iso.slice(2)}Z`)) : tlv(0x18, Buffer.from(`${iso}Z`));
}

const OID = {
  ecdsaSha256: '1.2.840.10045.4.3.2',
  commonName: '2.5.4.3',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  extKeyUsage: '2.5.29.37',
  subjectAltName: '2.5.29.17',
  subjectKeyId: '2.5.29.14',
  authorityKeyId: '2.5.29.35',
  serverAuth: '1.3.6.1.5.5.7.3.1',
  clientAuth: '1.3.6.1.5.5.7.3.2',
};

const name = (cn: string) => seq(set(seq(oid(OID.commonName), utf8(cn))));
const ext = (id: string, critical: boolean, value: Buffer) =>
  seq(oid(id), ...(critical ? [bool(true)] : []), octets(value));

/** keyUsage bits: digitalSignature(0), keyCertSign(5), cRLSign(6). */
function keyUsage(ca: boolean): Buffer {
  return ca ? bits(Buffer.from([0x06]), 1) : bits(Buffer.from([0x80]), 7);
}

function ipBytes(ip: string): Buffer {
  if (isIP(ip) === 4) return Buffer.from(ip.split('.').map(Number));
  // IPv6: expand `::`.
  const [head, tail = ''] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = ip.includes('::') ? (tail ? tail.split(':') : []) : [];
  const groups = [...h, ...Array<string>(8 - h.length - t.length).fill('0'), ...t];
  return Buffer.concat(groups.map((g) => Buffer.from(g.padStart(4, '0'), 'hex')));
}

/** SHA-1 of the subjectPublicKey bits (RFC 5280 §4.2.1.2 method 1). */
function keyId(spkiDer: Buffer): Buffer {
  // SubjectPublicKeyInfo = SEQ { AlgorithmIdentifier, BIT STRING }: hash the whole SPKI — stable and unique enough here.
  return createHash('sha1').update(spkiDer).digest();
}

// ── Issuing ──────────────────────────────────────────────────────────────────────────────────────────────────────

export interface IssuedCert {
  /** PEM certificate. */
  cert: string;
  /** PEM PKCS#8 private key. */
  key: string;
}

export interface IssueOptions {
  /** Subject common name. */
  cn: string;
  /** Certificate authority (keyCertSign, pathLen 0). */
  ca?: boolean;
  /** Subject alternative names (DNS names and IP addresses). */
  dns?: readonly string[];
  ips?: readonly string[];
  /** Extended key usages. */
  serverAuth?: boolean;
  clientAuth?: boolean;
  /** Validity start (default now minus 5 minutes for clock skew) and length in days. */
  notBefore?: Date;
  days: number;
  /** Issuer: absent = self-signed. */
  issuer?: { cert: string; key: string };
}

const pem = (label: string, der: Buffer) =>
  `-----BEGIN ${label}-----\n${der
    .toString('base64')
    .match(/.{1,64}/g)!
    .join('\n')}\n-----END ${label}-----\n`;

/** DER of the first PEM block. */
export function pemToDer(text: string): Buffer {
  const b64 = text.replace(/-----(BEGIN|END) [A-Z ]+-----/g, '').replace(/\s+/g, '');
  return Buffer.from(b64, 'base64');
}

/** Issues a certificate with a fresh EC P-256 key. */
export function issueCert(o: IssueOptions, keys = generateKeyPairSync('ec', { namedCurve: 'P-256' })): IssuedCert {
  const spki = keys.publicKey.export({ type: 'spki', format: 'der' });
  const issuerKey: KeyObject | string = o.issuer ? o.issuer.key : keys.privateKey;
  const issuerName = o.issuer ? issuerCn(o.issuer.cert) : o.cn;
  const issuerKeyId = o.issuer ? keyId(issuerSpki(o.issuer.cert)) : keyId(spki);
  const notBefore = o.notBefore ?? new Date(Date.now() - 5 * 60_000);
  const notAfter = new Date(notBefore.getTime() + o.days * 86_400_000);
  const serial = randomBytes(16);
  serial[0]! &= 0x7f;
  const sigAlg = seq(oid(OID.ecdsaSha256));
  const exts: Buffer[] = [
    ext(OID.basicConstraints, true, o.ca ? seq(bool(true), int(Buffer.from([0]))) : seq()),
    ext(OID.keyUsage, true, keyUsage(o.ca === true)),
    ext(OID.subjectKeyId, false, octets(keyId(spki))),
    ext(OID.authorityKeyId, false, seq(ctx(0, issuerKeyId, false))),
  ];
  const eku = [...(o.serverAuth ? [oid(OID.serverAuth)] : []), ...(o.clientAuth ? [oid(OID.clientAuth)] : [])];
  if (eku.length) exts.push(ext(OID.extKeyUsage, false, seq(...eku)));
  const sans = [
    ...(o.dns ?? []).map((d) => ctx(2, Buffer.from(d, 'ascii'), false)),
    ...(o.ips ?? []).filter((ip) => isIP(ip) !== 0).map((ip) => ctx(7, ipBytes(ip), false)),
  ];
  if (sans.length) exts.push(ext(OID.subjectAltName, false, seq(...sans)));
  const tbs = seq(
    ctx(0, int(Buffer.from([2]))),
    int(serial),
    sigAlg,
    name(issuerName),
    seq(time(notBefore), time(notAfter)),
    name(o.cn),
    spki,
    ctx(3, seq(...exts)),
  );
  const signature = sign('sha256', tbs, issuerKey);
  const der = seq(tbs, sigAlg, bits(signature));
  return {
    cert: pem('CERTIFICATE', der),
    key: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
  };
}

/** A self-signed CA (10 years by default). */
export function createCa(cn: string, days = 3650): IssuedCert {
  return issueCert({ cn, ca: true, days });
}

/** `sha256:<hex>` of a certificate's DER — what join tokens pin (decision 44). */
export function certFingerprint(certPem: string): string {
  return `sha256:${createHash('sha256').update(pemToDer(certPem)).digest('hex')}`;
}

// The issuer's name and key come from its certificate (parsed by node:crypto).
function issuerCn(certPem: string): string {
  const subject = new X509Certificate(certPem).subject;
  const m = /(?:^|\n)CN=([^\n]+)/.exec(subject);
  if (!m) throw new Error('issuer certificate has no CN');
  return m[1]!;
}

function issuerSpki(certPem: string): Buffer {
  return new X509Certificate(certPem).publicKey.export({ type: 'spki', format: 'der' });
}
