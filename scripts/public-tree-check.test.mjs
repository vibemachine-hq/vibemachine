// Public-tree deny-list check (task VM-57): hashed values are found in context, never printed, allow markers work,
// and the committed deny-list is well-formed. The sample values below are neutral placeholders.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ALLOW_MARKER,
  DENYLIST_FILE,
  candidates,
  denyMatcher,
  hashList,
  hashValue,
  parsePlainList,
  scanFiles,
} from './public-tree-check.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'vibem-public-tree-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const plain = [
  '# private list',
  'owner email | someone@mail.example',
  'owner LAN range | 198.51.100.',
  'owner git host | git.home.example',
  'owner tooling | secrettool',
  'owner path | /srv/owner/projects',
].join('\n');
const list = hashList(parsePlainList(plain), 'fixed-salt');
const match = denyMatcher(list);

describe('public-tree check (VM-57)', () => {
  it('stores only salted hashes, never the values', () => {
    const json = JSON.stringify(list);
    for (const v of ['someone@mail.example', '198.51.100.', 'git.home.example', 'secrettool']) {
      expect(json).not.toContain(v);
    }
    expect(list.entries[0]).toEqual({ label: 'owner email', sha256: hashValue('fixed-salt', 'someone@mail.example') });
    expect(hashList(parsePlainList(plain), 'other-salt').entries[0].sha256).not.toBe(list.entries[0].sha256);
  });

  it('finds denied values inside URLs, addresses, paths and mixed case', () => {
    const text = [
      'contact: Someone@Mail.Example', // 1
      'remote ssh://git@git.home.example:2222/o/r.git', // 2
      'master at http://198.51.100.140:3100/', // 3
      'see /srv/owner/projects/SecretTool/run.sh', // 4
      'run secrettool-agent now', // 5
      'harmless: mail.example, 198.51.10.4, home.example, secrettools, xgit.home.example.org', // 6
    ].join('\n');
    expect(match(text)).toEqual([
      { line: 1, label: 'owner email' },
      { line: 2, label: 'owner git host' },
      { line: 3, label: 'owner LAN range' },
      { line: 4, label: 'owner path' },
      { line: 4, label: 'owner tooling' },
      { line: 5, label: 'owner tooling' },
    ]);
  });

  it('skips lines carrying the allow marker', () => {
    expect(match(`secrettool is named here on purpose // ${ALLOW_MARKER}`)).toEqual([]);
  });

  it('splits tokens at separators and keeps every contiguous slice', () => {
    const c = candidates('git@Host.Example:22');
    for (const v of ['git', 'host', 'host.example', 'git@host.example', 'host.example:22', '.example:']) {
      expect(c.has(v)).toBe(true);
    }
    expect(c.has('ost.example')).toBe(false);
  });

  it('rejects malformed plain lists', () => {
    expect(() => parsePlainList('no separator here')).toThrow(/label \| value/);
    expect(() => parsePlainList('label | two words')).toThrow(/single token/);
    expect(() => parsePlainList('label |')).toThrow(/empty/);
  });

  it('scans files with paths relative to the root and skips binaries and the deny-list itself', () => {
    writeFileSync(join(dir, 'a.md'), 'ok\nuses secrettool\n');
    writeFileSync(join(dir, 'b.bin'), Buffer.from([0, 1, 2, ...Buffer.from('secrettool')]));
    writeFileSync(join(dir, 'list.json'), 'secrettool');
    const hits = scanFiles(
      dir,
      ['a.md', 'b.bin', 'list.json', 'missing.txt'].map((f) => join(dir, f)),
      match,
      new Set(['list.json']),
    );
    expect(hits).toEqual([{ file: 'a.md', line: 2, label: 'owner tooling' }]);
  });

  it('the committed deny-list is well-formed and the CLI hashes a plain list without echoing it', () => {
    const committed = JSON.parse(readFileSync(join(root, DENYLIST_FILE), 'utf8'));
    expect(committed.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(committed.entries.length).toBeGreaterThan(0);
    for (const e of committed.entries)
      expect(e).toEqual({ label: expect.any(String), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const file = join(dir, 'plain.txt');
    writeFileSync(file, plain);
    const out = execFileSync(
      'node',
      [join(root, 'scripts/public-tree-check.mjs'), '--hash', file, '--salt', 'fixed-salt'],
      {
        encoding: 'utf8',
      },
    );
    expect(JSON.parse(out).entries).toEqual(list.entries);
    expect(out).not.toContain('secrettool');
  });

  it('the CLI passes a clean file against the committed deny-list', () => {
    const listFile = join(dir, 'clean.txt');
    writeFileSync(listFile, 'nothing denied here\n');
    const ok = execFileSync('node', [join(root, 'scripts/public-tree-check.mjs'), listFile], { encoding: 'utf8' });
    expect(ok).toMatch(/Public-tree check ok: 1 file/);
  });
});
