import { createDecipheriv, createECDH, createPublicKey, createVerify, hkdfSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { encryptPayload, generateVapidKeys, sendPush, vapidAuthorization, type PushTransport } from './webpush.js';

/** The browser's side of RFC 8291: decrypts what `encryptPayload` produced. */
function decrypt(body: Buffer, uaPrivate: Buffer, uaPublic: Buffer, auth: Buffer): string {
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idlen = body.readUInt8(20);
  const asPublic = body.subarray(21, 21 + idlen);
  const record = body.subarray(21 + idlen);
  expect(rs).toBe(4096);
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(uaPrivate);
  const shared = ecdh.computeSecret(asPublic);
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', shared, auth, info, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(record.subarray(record.length - 16));
  const plain = Buffer.concat([d.update(record.subarray(0, record.length - 16)), d.final()]);
  expect(plain[plain.length - 1]).toBe(2); // last-record delimiter
  return plain.subarray(0, plain.length - 1).toString();
}

function browser() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    priv: ecdh.getPrivateKey(),
    pub: ecdh.getPublicKey(),
    auth,
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') },
  };
}

describe('web push crypto (task 86)', () => {
  it('encrypts a payload the subscription can decrypt (RFC 8291 aes128gcm)', () => {
    const b = browser();
    const body = encryptPayload('{"title":"Блокуюче питання"}', b.keys);
    expect(decrypt(body, b.priv, b.pub, b.auth)).toBe('{"title":"Блокуюче питання"}');
    // A fresh salt and ephemeral key every time.
    expect(encryptPayload('x', b.keys).subarray(0, 16)).not.toEqual(encryptPayload('x', b.keys).subarray(0, 16));
    expect(() => encryptPayload('x'.repeat(5000), b.keys)).toThrow(/too large/);
  });

  it('matches the RFC 8291 Appendix A test vector', () => {
    const asPrivate = Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url');
    const as = createECDH('prime256v1');
    as.setPrivateKey(asPrivate);
    const body = encryptPayload(
      'When I grow up, I want to be a watermelon',
      {
        p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
        auth: 'BTBZMqHH6r4Tts7J_aSIgg',
      },
      {
        salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'),
        ephemeral: { privateKey: asPrivate, publicKey: as.getPublicKey() },
      },
    );
    expect(body.toString('base64url')).toBe(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    );
  });

  it('signs a VAPID JWT for the endpoint origin with ES256', () => {
    const vapid = generateVapidKeys();
    const now = Date.parse('2026-11-28T00:00:00Z');
    const h = vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', vapid, 'mailto:x@example.org', now);
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h)!;
    expect(m[4]).toBe(vapid.publicKey);
    const claims = JSON.parse(Buffer.from(m[2]!, 'base64url').toString());
    expect(claims).toEqual({ aud: 'https://fcm.googleapis.com', exp: now / 1000 + 43200, sub: 'mailto:x@example.org' });
    const pub = Buffer.from(vapid.publicKey, 'base64url');
    const key = createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: pub.subarray(1, 33).toString('base64url'),
        y: pub.subarray(33).toString('base64url'),
      },
      format: 'jwk',
    });
    const ok = createVerify('SHA256')
      .update(`${m[1]}.${m[2]}`)
      .verify({ key, dsaEncoding: 'ieee-p1363' }, Buffer.from(m[3]!, 'base64url'));
    expect(ok).toBe(true);
  });

  it('sends one POST with the encrypted body and the push headers', async () => {
    const b = browser();
    const calls: { url: string; headers: Record<string, string>; body: Buffer }[] = [];
    const transport: PushTransport = {
      post: async (url, headers, body) => {
        calls.push({ url, headers, body });
        return { status: 201 };
      },
    };
    const res = await sendPush(
      transport,
      { endpoint: 'https://push.example.org/s/1', ...b.keys },
      { title: 't', url: '/inbox?item=1' },
      generateVapidKeys(),
      { subject: 'mailto:x@example.org', urgency: 'high', topic: 'inbox.01K/x' },
    );
    expect(res.status).toBe(201);
    expect(calls[0]!.headers).toMatchObject({
      'content-encoding': 'aes128gcm',
      urgency: 'high',
      ttl: '86400',
      topic: 'inbox01Kx',
    });
    expect(JSON.parse(decrypt(calls[0]!.body, b.priv, b.pub, b.auth))).toEqual({ title: 't', url: '/inbox?item=1' });
  });
});
