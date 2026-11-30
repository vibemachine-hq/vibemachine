// Deploy keys in OpenSSH format (task VM-129): a PKCS#8 Ed25519 key becomes an OpenSSH private key that this host's
// ssh-keygen loads (OpenSSH 9.2 cannot load the PEM), with the same public key; other keys pass through.
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openSshPrivateKey } from './ssh-key.js';

const hasKeygen = (() => {
  try {
    execFileSync('ssh-keygen', ['-?'], { stdio: 'ignore' });
    return true;
  } catch (err) {
    return (err as { status?: number }).status !== undefined && (err as { code?: string }).code !== 'ENOENT';
  }
})();

describe('openSshPrivateKey (task VM-129)', () => {
  it.skipIf(!hasKeygen)('ssh-keygen loads the converted key and derives the same public key', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const converted = openSshPrivateKey(pem, 'vibemachine-p');
    expect(converted).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----\n[\s\S]+\n-----END OPENSSH PRIVATE KEY-----\n$/);
    const dir = mkdtempSync(join(tmpdir(), 'vibem-sshkey-'));
    try {
      const file = join(dir, 'k');
      writeFileSync(file, converted, { mode: 0o600 });
      const line = execFileSync('ssh-keygen', ['-y', '-f', file], { encoding: 'utf8' }).trim();
      const raw = (publicKey.export({ format: 'jwk' }) as { x: string }).x;
      const blob = Buffer.concat([
        Buffer.from([0, 0, 0, 11]),
        Buffer.from('ssh-ed25519'),
        Buffer.from([0, 0, 0, 32]),
        Buffer.from(raw, 'base64url'),
      ]).toString('base64');
      expect(line.split(' ').slice(0, 2)).toEqual(['ssh-ed25519', blob]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('other keys and garbage pass through unchanged', () => {
    const openssh = '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n';
    expect(openSshPrivateKey(openssh)).toBe(openssh);
    const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    expect(openSshPrivateKey(rsa)).toBe(rsa);
    expect(openSshPrivateKey('-----BEGIN PRIVATE KEY-----\nnot a key\n-----END PRIVATE KEY-----')).toContain(
      'not a key',
    );
  });
});
