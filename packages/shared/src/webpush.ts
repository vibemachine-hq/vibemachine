/**
 * Web Push (task 86, SPEC §11): message encryption (RFC 8291, `aes128gcm` content coding of RFC 8188) and VAPID
 * authentication (RFC 8292) with `node:crypto` only — the common `web-push` package is MPL-2.0, which the licence
 * policy does not allow. A push is one POST to the subscription's endpoint (the browser vendor's push service):
 * encrypted body, `Authorization: vapid t=<ES256 JWT>, k=<public key>`, `TTL` and `Urgency`.
 */
import { createCipheriv, createECDH, createPrivateKey, createSign, hkdfSync, randomBytes } from 'node:crypto';

export interface VapidKeys {
  /** Uncompressed P-256 point (65 bytes), base64url — the browser's `applicationServerKey`. */
  publicKey: string;
  /** The private scalar (32 bytes), base64url. */
  privateKey: string;
}

export interface PushKeys {
  /** The subscription's P-256 public key (65 bytes), base64url. */
  p256dh: string;
  /** The subscription's auth secret (16 bytes), base64url. */
  auth: string;
}

const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString('base64url');
const fromB64u = (s: string) => Buffer.from(s, 'base64url');

export function generateVapidKeys(): VapidKeys {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey()) };
}

/** A JWK of the VAPID key pair, for signing with `node:crypto`. */
function vapidJwk(keys: VapidKeys) {
  const pub = fromB64u(keys.publicKey);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('VAPID public key must be an uncompressed P-256 point');
  return {
    kty: 'EC',
    crv: 'P-256',
    x: b64u(pub.subarray(1, 33)),
    y: b64u(pub.subarray(33, 65)),
    d: keys.privateKey,
  };
}

/**
 * `Authorization` header value for a push service (RFC 8292): an ES256 JWT `{aud: origin of the endpoint, exp: now +
 * 12 h, sub}` and the public key.
 */
export function vapidAuthorization(endpoint: string, keys: VapidKeys, subject: string, now = Date.now()): string {
  const header = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(
    Buffer.from(
      JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject }),
    ),
  );
  const key = createPrivateKey({ key: vapidJwk(keys), format: 'jwk' });
  // ieee-p1363 = the raw r||s signature JWS wants (not DER).
  const sig = createSign('SHA256').update(`${header}.${claims}`).sign({ key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${header}.${claims}.${b64u(sig)}, k=${keys.publicKey}`;
}

const RECORD_SIZE = 4096;

/**
 * Encrypts a payload for one subscription (RFC 8291 §3.4): an ephemeral ECDH key with the subscription's key, the
 * auth secret mixed in through HKDF, one AES-128-GCM record with the `0x02` delimiter. Returns the request body
 * (header `salt | rs | idlen | keyid` + ciphertext). `salt`/`ephemeral` are injectable for tests.
 */
export function encryptPayload(
  payload: Buffer | string,
  keys: PushKeys,
  opts: { salt?: Buffer; ephemeral?: { publicKey: Buffer; privateKey: Buffer } } = {},
): Buffer {
  const uaPublic = fromB64u(keys.p256dh);
  const authSecret = fromB64u(keys.auth);
  if (uaPublic.length !== 65) throw new Error('p256dh must be a 65-byte P-256 point');
  if (authSecret.length < 16) throw new Error('auth must be 16 bytes');
  const ecdh = createECDH('prime256v1');
  if (opts.ephemeral) ecdh.setPrivateKey(opts.ephemeral.privateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const salt = opts.salt ?? randomBytes(16);

  // IKM = HKDF(auth, ecdh_secret, "WebPush: info" || 0x00 || ua_public || as_public, 32)
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));

  const plain = Buffer.concat([Buffer.isBuffer(payload) ? payload : Buffer.from(payload), Buffer.from([2])]);
  if (plain.length + 16 > RECORD_SIZE) throw new Error('push payload too large (max ~4 KB)');
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, body]);
}

export type PushUrgency = 'very-low' | 'low' | 'normal' | 'high';

/** What a push service answered. 404/410 = the subscription is gone (delete it). */
export interface PushResult {
  status: number;
  body?: string;
}

/** Sends one HTTP request to a push service (fetch in production, a fake in tests). */
export interface PushTransport {
  post(url: string, headers: Record<string, string>, body: Buffer): Promise<PushResult>;
}

export const fetchTransport: PushTransport = {
  async post(url, headers, body) {
    const res = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(15_000) });
    return { status: res.status, body: res.ok ? '' : (await res.text()).slice(0, 500) };
  },
};

/** Encrypts and sends one notification payload (JSON) to a subscription. */
export async function sendPush(
  transport: PushTransport,
  sub: { endpoint: string } & PushKeys,
  payload: unknown,
  vapid: VapidKeys,
  opts: { subject: string; ttl?: number; urgency?: PushUrgency; topic?: string },
): Promise<PushResult> {
  const body = encryptPayload(JSON.stringify(payload), sub);
  const headers: Record<string, string> = {
    'content-type': 'application/octet-stream',
    'content-encoding': 'aes128gcm',
    ttl: String(opts.ttl ?? 24 * 3600),
    urgency: opts.urgency ?? 'normal',
    authorization: vapidAuthorization(sub.endpoint, vapid, opts.subject),
  };
  // Topic (≤ 32 URL-safe chars) lets a newer push replace an undelivered older one with the same topic.
  if (opts.topic) headers.topic = opts.topic.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
  return transport.post(sub.endpoint, headers, body);
}
