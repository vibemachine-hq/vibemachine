/**
 * Deploy keys for `ssh -i` (task VM-129). The master generates and stores Ed25519 deploy keys as PKCS#8 PEM
 * (`-----BEGIN PRIVATE KEY-----`), which OpenSSH reads only when built against an OpenSSL that loads Ed25519 PEM keys —
 * OpenSSH 9.2 of Debian 12 does not ("invalid format"). The node therefore writes the key in OpenSSH's own format
 * (`-----BEGIN OPENSSH PRIVATE KEY-----`, unencrypted), which every OpenSSH since 6.5 reads. Other keys keep their
 * format; only their white space is put right ({@link cleanKey}).
 */
import { createPrivateKey, randomBytes } from 'node:crypto';

const str = (b: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length);
  return Buffer.concat([len, b]);
};
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};

const KEY_BLOCK = /-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----[\s\S]*?-----END \1PRIVATE KEY-----/; // secret-scan: allow (pattern)

/**
 * The key block alone, with `\n` line ends and a last one (VM-2500): the check on save ignores white space, but ssh
 * loads no OpenSSH key with Windows line ends, a byte order mark, indented lines or a missing last line end.
 */
function cleanKey(text: string): string {
  const block = KEY_BLOCK.exec(text)?.[0];
  if (!block) return text;
  return `${block
    .split(/\r\n?|\n/)
    .map((l) => l.trim())
    .join('\n')}\n`;
}

/** The key as ssh loads it; one that is not PKCS#8 Ed25519 keeps its format. */
export function openSshPrivateKey(text: string, comment = 'vibemachine'): string {
  const pem = cleanKey(text);
  if (!pem.includes('-----BEGIN PRIVATE KEY-----')) return pem;
  let jwk: { kty?: string; crv?: string; d?: string; x?: string };
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') return pem;
    jwk = key.export({ format: 'jwk' }) as typeof jwk;
  } catch {
    return pem;
  }
  const seed = Buffer.from(jwk.d!, 'base64url');
  const pub = Buffer.from(jwk.x!, 'base64url');
  const type = Buffer.from('ssh-ed25519');
  const publicBlob = Buffer.concat([str(type), str(pub)]);
  const check = randomBytes(4).readUInt32BE(0);
  let priv = Buffer.concat([
    u32(check),
    u32(check),
    str(type),
    str(pub),
    str(Buffer.concat([seed, pub])),
    str(Buffer.from(comment)),
  ]);
  // Padded to the cipher block size (8 for "none") with 1, 2, 3, …
  const pad = (8 - (priv.length % 8)) % 8;
  priv = Buffer.concat([priv, Buffer.from(Array.from({ length: pad }, (_, i) => i + 1))]);
  const body = Buffer.concat([
    Buffer.from('openssh-key-v1\0'),
    str(Buffer.from('none')),
    str(Buffer.from('none')),
    str(Buffer.alloc(0)),
    u32(1),
    str(publicBlob),
    str(priv),
  ]).toString('base64');
  const lines = body.match(/.{1,70}/g) ?? [];
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines.join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n`;
}
