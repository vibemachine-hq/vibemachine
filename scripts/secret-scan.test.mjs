// Secret scan (task 242): fake tokens in fixtures are found, the output is masked, allow markers and the allowlist work.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { Redactor } from '../packages/shared/src/redact.ts';
import { ALLOW_MARKER, allowMatcher, fixtureDirs, mask, scanFiles, scanText } from './secret-scan.mjs';

const dir = mkdtempSync(join(tmpdir(), 'vibem-secret-scan-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Built at runtime so this file itself holds no complete token shape.
const fakeToken = ['ghp', '_', 'A1b2C3d4E5f6G7h8I9j0K1l2'].join('');

const samples = {
  'anthropic-key': ['sk', 'ant-api03-AbCdEf123456'].join('-'),
  'openai-key': ['sk', 'proj-AbCdEfGh1234567890abcd'].join('-'),
  'github-token': fakeToken,
  'vibem-token': ['vbm', 'AbCdEf0123456789xyz'].join('_'),
  bearer: 'Authorization: Bearer abcdef0123456789',
  jwt: ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'c2lnbmF0dXJlLXZhbHVl'].join('.'),
  'private-key': '-----BEGIN RSA PRIVATE KEY-----',
  'hex-token': `token: ${'0123456789abcdef'.repeat(2)}01234567`,
  'url-password': 'https://user:hunter2pass@git.example.com/repo.git',
  'env-secret': 'GITEA_TOKEN=abcdef0123456789',
};

describe('secret scan', () => {
  it('detects every pattern shape, and the Redactor redacts the same samples', () => {
    const redactor = new Redactor();
    for (const [name, sample] of Object.entries(samples)) {
      const hits = scanText(`prefix\n${sample}\n`);
      expect(hits.map((h) => h.pattern)).toContain(name);
      expect(hits[0].line).toBe(2);
      // The Redactor needs the whole PEM block; the line-based scanner flags its header.
      const full = name === 'private-key' ? `${sample}\nMIIE\n-----END RSA PRIVATE KEY-----` : sample;
      expect(redactor.redactString(full)).not.toBe(full);
    }
  });

  it('ignores placeholders, already redacted values and metric names', () => {
    expect(scanText('Authorization: Bearer [REDACTED]')).toEqual([]);
    expect(scanText('GITEA_TOKEN=$GITEA_TOKEN_VALUE')).toEqual([]);
    expect(scanText('vibem_process_resident_memory_bytes 123')).toEqual([]);
    expect(scanText('commit 0123456789abcdef0123456789abcdef01234567')).toEqual([]);
  });

  it('masks values: only the first 4 characters and the length', () => {
    expect(mask(fakeToken)).toBe(`ghp_… (${fakeToken.length} chars)`);
    const [hit] = scanText(`{"auth":"${fakeToken}"}`);
    expect(hit.masked).not.toContain(fakeToken.slice(4));
    // Prefix patterns mask the secret, not the key.
    const [bearer] = scanText('Bearer abcdef0123456789');
    expect(bearer.masked).toBe('abcd… (16 chars)');
  });

  it('skips lines with the allow marker', () => {
    expect(scanText(`const t = '${fakeToken}'; // ${ALLOW_MARKER}`)).toEqual([]);
  });

  it('finds a fake token in a fixture file and honours the allowlist', () => {
    const fixtures = join(dir, 'packages/demo/test/fixtures');
    mkdirSync(join(dir, 'packages/demo/node_modules/x/fixtures'), { recursive: true });
    mkdirSync(fixtures, { recursive: true });
    writeFileSync(join(fixtures, 'run.jsonl'), `{"type":"init"}\n{"env":"${fakeToken}"}\n`);
    writeFileSync(join(fixtures, 'blob.bin'), Buffer.from([0, 1, 2, ...Buffer.from(fakeToken)]));
    expect(fixtureDirs(dir)).toEqual([fixtures]);

    const files = [join(fixtures, 'run.jsonl'), join(fixtures, 'blob.bin')];
    expect(scanFiles(dir, files)).toEqual([
      {
        file: 'packages/demo/test/fixtures/run.jsonl',
        line: 2,
        pattern: 'github-token',
        masked: mask(fakeToken),
      },
    ]);
    expect(scanFiles(dir, files, allowMatcher([{ path: 'packages/*/test/fixtures/**' }]))).toEqual([]);
    expect(scanFiles(dir, files, allowMatcher([{ path: 'packages/**', pattern: 'jwt' }]))).toHaveLength(1);
  });

  it('CLI exits 1 with file:line and the pattern name, never the value', () => {
    const script = fileURLToPath(new URL('./secret-scan.mjs', import.meta.url));
    const file = join(dir, 'leak.jsonl');
    writeFileSync(file, `{"token":"${fakeToken}"}\n`);
    let err = { status: 0, stderr: '' };
    try {
      execFileSync(process.execPath, [script, file], { encoding: 'utf8', stdio: 'pipe' });
    } catch (e) {
      err = e;
    }
    expect(err.status).toBe(1);
    expect(err.stderr).toMatch(/leak\.jsonl:1 {2}github-token {2}ghp_…/);
    expect(err.stderr).not.toContain(fakeToken);
  });
});
