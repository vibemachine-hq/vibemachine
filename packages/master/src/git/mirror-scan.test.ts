// Pre-push scan of public mirror pushes (task VM-869): ranges, blob sizes, denied paths, allowlists, redaction and
// gitleaks (a fake runner; the real binary too when it is installed).
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  allowed,
  deniedPattern,
  globToRegExp,
  hasAllowMarker,
  hostGitleaks,
  parseReport,
  redactSecret,
  RULE_BLOB_SIZE,
  RULE_DENIED_PATH,
  RULE_GITLEAKS_UNAVAILABLE,
  scanRange,
  scanSummary,
  type GitleaksRunner,
} from './mirror-scan.js';
import { hostGitExec } from './mirrors.js';

// Built at runtime so this file itself never trips a secret scanner (gitleaks, GitHub push protection).
const AWS = ['AKIA', 'IOSFODNN7', 'EXAMPL2'].join('');
const AWS_OLD = ['AKIA', 'IOSFODNN7', 'EXAMPL3'].join('');

let tmp: string;
let work: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-scan-test-'));
  work = join(tmp, 'w');
  git('init', '--quiet', '-b', 'main', work);
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
async function commit(files: Record<string, string | Buffer>, message = 'c'): Promise<string> {
  for (const [name, content] of Object.entries(files)) {
    const path = join(work, name);
    execFileSync('mkdir', ['-p', join(path, '..')]);
    await writeFile(path, content);
  }
  git('-C', work, 'add', '-A');
  git('-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', message);
  return git('-C', work, 'rev-parse', 'HEAD');
}

/** A gitleaks stand-in: reports what `report` returns for the range it got. */
function fakeGitleaks(report: (range: string) => unknown[] = () => [], version: string | null = 'gitleaks v8.30.1') {
  const calls: { range: string; config: string | null }[] = [];
  const runner: GitleaksRunner = {
    version: async () => version,
    scanDir: async () => '[]',
    scan: async (_dir, range, config) => {
      calls.push({ range, config });
      return JSON.stringify(report(range));
    },
  };
  return { runner, calls };
}

const base = { exec: hostGitExec, maxBlobBytes: 1024 * 1024, deniedPaths: ['core.[0-9]*', '*.pem', '.env'], allow: [] };

describe('glob patterns (VM-869)', () => {
  it('matches file names anywhere without /, paths with /', () => {
    expect(deniedPattern('a/b/core.38601', ['core.[0-9]*'])).toBe('core.[0-9]*');
    expect(deniedPattern('src/core.ts', ['core.[0-9]*'])).toBeNull();
    expect(deniedPattern('certs/server.pem', ['*.pem'])).toBe('*.pem');
    expect(deniedPattern('.env', ['.env'])).toBe('.env');
    expect(deniedPattern('.env.example', ['.env'])).toBeNull();
    expect(deniedPattern('deploy/secrets/x.txt', ['deploy/**'])).toBe('deploy/**');
    expect(deniedPattern('other/deploy/x', ['/deploy/**'])).toBeNull();
    expect(globToRegExp('**/id_rsa').test('id_rsa')).toBe(true);
    expect(globToRegExp('**/id_rsa').test('a/b/id_rsa')).toBe(true);
    expect(globToRegExp('a?c').test('a/c')).toBe(false);
    expect(globToRegExp('x[!0-9]').test('x1')).toBe(false);
  });

  it('allow entries match exactly or with * as the commit', () => {
    const allow = new Set(['abc:f.txt:aws:3', '*:core.1:denied-path']);
    expect(allowed('abc:f.txt:aws:3', allow)).toBe(true);
    expect(allowed('abd:f.txt:aws:3', allow)).toBe(false);
    expect(allowed('fff:core.1:denied-path', allow)).toBe(true);
  });

  it('redacts secrets to a prefix and the length', () => {
    expect(redactSecret(AWS)).toBe('AKIA…(20 chars)');
    expect(redactSecret('short-pw')).toBe('…(8 chars)');
    expect(redactSecret('')).toBe('(empty)');
    const [f] = parseReport(
      JSON.stringify([
        {
          RuleID: 'aws-access-token',
          Secret: AWS,
          Match: `key = ${AWS}`,
          File: 'a.txt',
          Commit: 'c1',
          StartLine: 4,
          Fingerprint: 'c1:a.txt:aws-access-token:4',
        },
      ]),
    );
    expect(f).toEqual({
      kind: 'secret',
      rule: 'aws-access-token',
      commit: 'c1',
      file: 'a.txt',
      line: 4,
      match: 'AKIA…(20 chars)',
      fingerprint: 'c1:a.txt:aws-access-token:4',
    });
    expect(JSON.stringify(f)).not.toContain(AWS.slice(4));
    expect(() => parseReport('nope')).toThrow(/no readable JSON/);
  });
});

describe('scanRange (VM-869)', () => {
  it('scans only the commits the mirror lacks: a large blob, a denied path and a planted secret', async () => {
    const first = await commit({ 'README.md': 'hello\n', 'big-old.bin': Buffer.alloc(2 * 1024 * 1024, 1) });
    const tip = await commit({
      'dumps/core.38601': 'ELF',
      'blob.bin': Buffer.alloc(1024 * 1024 + 10, 2),
      'leak.txt': `aws = ${AWS}\n`,
      'src/core.ts': 'export {};\n',
    });
    const leaks = fakeGitleaks((range) =>
      range.startsWith(tip)
        ? [{ RuleID: 'aws-access-token', Secret: AWS, File: 'leak.txt', Commit: tip, StartLine: 1 }]
        : [],
    );
    const scan = await scanRange({ ...base, gitleaks: leaks.runner, repoDir: work, tip, exclude: [first] });
    expect(scan.status).toBe('findings');
    expect(scan.commits).toBe(1);
    expect(scan.range).toBe(`${tip} --not ${first}`);
    expect(leaks.calls).toEqual([{ range: `${tip} --not ${first}`, config: null }]);
    const byRule = Object.fromEntries(scan.findings.map((f) => [f.rule, f]));
    // The old 2 MiB blob is already on the mirror: only the new one counts.
    expect(scan.findings.filter((f) => f.rule === RULE_BLOB_SIZE).map((f) => f.file)).toEqual(['blob.bin']);
    expect(byRule[RULE_BLOB_SIZE]).toMatchObject({ commit: tip, match: '1.0 MiB (limit 1 MiB)' });
    expect(byRule[RULE_DENIED_PATH]).toMatchObject({
      file: 'dumps/core.38601',
      match: 'core.[0-9]*',
      fingerprint: `${tip}:dumps/core.38601:${RULE_DENIED_PATH}`,
    });
    expect(byRule['aws-access-token']).toMatchObject({ file: 'leak.txt', match: 'AKIA…(20 chars)', line: 1 });
    expect(scan.findings).toHaveLength(3);
    expect(scan.gitleaks).toBe('gitleaks v8.30.1');
    expect(scanSummary(scan)).toMatch(/^scan: 3 findings \(1 commit, gitleaks v8\.30\.1, \d+\.\d s\)$/);

    // The first push scans the whole history (the old blob too).
    const full = await scanRange({ ...base, gitleaks: fakeGitleaks().runner, repoDir: work, tip, exclude: [] });
    expect(full.commits).toBe(2);
    expect(
      full.findings
        .filter((f) => f.rule === RULE_BLOB_SIZE)
        .map((f) => f.file)
        .sort(),
    ).toEqual(['big-old.bin', 'blob.bin']);
  });

  it('names every blob over the limit; accepting those findings accepts nothing else', async () => {
    const files = Array.from({ length: 60 }, (_, i) => `video-${i}.bin`);
    const first = await commit(Object.fromEntries(files.map((f) => [f, `${f} `.repeat(20)])));
    const tip = await commit({ 'video-7.bin': 'small', 'late.bin': 'late '.repeat(40) });
    const scan = (allow: string[]) =>
      scanRange({
        ...base,
        maxBlobBytes: 100,
        gitleaks: fakeGitleaks().runner,
        repoDir: work,
        tip,
        exclude: [],
        allow,
      });
    const { findings } = await scan([]);
    // Named with the newest commit that touches the blob, like a removal.
    const at = (f: string) => (f === 'video-7.bin' || f === 'late.bin' ? tip : first);
    expect(findings.map((f) => f.fingerprint).sort()).toEqual(
      [...files, 'late.bin'].map((f) => `${at(f)}:${f}:${RULE_BLOB_SIZE}`).sort(),
    );
    const [open, ...accepted] = findings.map((f) => f.fingerprint);
    expect((await scan(accepted)).findings.map((f) => f.fingerprint)).toEqual([open]);
    expect((await scan([open!, ...accepted])).status).toBe('clean');
  });

  it('allowlists (config, .gitleaksignore, once) drop findings; nothing new is clean', async () => {
    const first = await commit({ 'a.txt': 'a' });
    const tip = await commit({ 'key.pem': 'x', 'leak.txt': 'secret' });
    const leaks = fakeGitleaks(() => [
      { RuleID: 'generic-api-key', Secret: 'abcdefghijklmnopqrstuvwxyz', File: 'leak.txt', Commit: tip, StartLine: 1 },
    ]);
    const run = (allow: string[], exclude = [first], tipSha = tip) =>
      scanRange({ ...base, gitleaks: leaks.runner, repoDir: work, tip: tipSha, exclude, allow });
    expect((await run([])).findings).toHaveLength(2);
    const ok = await run([`*:key.pem:${RULE_DENIED_PATH}`, `${tip}:leak.txt:generic-api-key:1`]);
    expect(ok).toMatchObject({ status: 'clean', allowed: 2, findings: [] });
    // A .gitleaksignore at the tip counts too (and a .gitleaks.toml is passed to gitleaks).
    const tip2 = await commit({
      '.gitleaksignore': `# fake fixture\n${tip}:leak.txt:generic-api-key:1\n`,
      '.gitleaks.toml': '[extend]\nuseDefault = true\n',
    });
    const s2 = await run([], [first], tip2);
    expect(s2.findings.map((f) => f.rule)).toEqual([RULE_DENIED_PATH]);
    expect(leaks.calls.at(-1)!.config).toMatch(/gitleaks\.toml$/);
    const none = await run([], [tip], tip);
    expect(none).toMatchObject({ status: 'clean', commits: 0, findings: [] });
  });

  // VM-1310: the gate's inline marker and gitleaks' own allow a known-fake value on their line.
  const MARK = ['secret-scan', ': allow (fake)'].join('');
  const GL_MARK = ['gitleaks', ':allow'].join('');

  it('drops secrets whose line carries an inline allow marker (reported Line or read from the blob)', async () => {
    const first = await commit({ 'a.txt': 'a' });
    const tip = await commit({
      'marked.ts': `const a = '${AWS}'; // ${MARK}\n`,
      'gl.ts': `\nconst b = '${AWS}'; // ${GL_MARK}\n`,
      'plain.ts': `const c = '${AWS}';\n`,
    });
    const row = (File: string, StartLine: number, Line?: string) => ({
      RuleID: 'aws-access-token',
      Secret: AWS,
      File,
      Commit: tip,
      StartLine,
      ...(Line !== undefined ? { Line } : {}),
    });
    // gitleaks with `Line` in its report.
    const withLine = fakeGitleaks(() => [
      row('marked.ts', 1, `const a = '${AWS}'; // ${MARK}`),
      row('plain.ts', 1, `const c = '${AWS}';`),
    ]);
    const s1 = await scanRange({ ...base, gitleaks: withLine.runner, repoDir: work, tip, exclude: [first] });
    expect(s1.findings.map((f) => f.file)).toEqual(['plain.ts']);
    expect(s1.allowed).toBe(1);
    // Without `Line` the line is read from the commit's blob.
    const noLine = fakeGitleaks(() => [row('marked.ts', 1), row('gl.ts', 2), row('plain.ts', 1)]);
    const s2 = await scanRange({ ...base, gitleaks: noLine.runner, repoDir: work, tip, exclude: [first] });
    expect(s2.findings.map((f) => f.file)).toEqual(['plain.ts']);
    expect(s2.allowed).toBe(2);
    // The same value without the marker is still a finding.
    const s3 = await scanRange({ ...base, gitleaks: noLine.runner, repoDir: work, tip, exclude: [first], allow: [] });
    expect(s3.status).toBe('findings');
    expect(hasAllowMarker(`x // ${MARK}`)).toBe(true);
    expect(hasAllowMarker(`x # ${GL_MARK}`)).toBe(true);
    expect(hasAllowMarker('x // secret-scan allow')).toBe(false);
  });

  it('fails closed without gitleaks', async () => {
    const tip = await commit({ 'a.txt': 'a' });
    const scan = await scanRange({
      ...base,
      gitleaks: fakeGitleaks(() => [], null).runner,
      repoDir: work,
      tip,
      exclude: [],
    });
    expect(scan.status).toBe('findings');
    expect(scan.gitleaks).toBe('unavailable');
    expect(scan.findings).toEqual([expect.objectContaining({ rule: RULE_GITLEAKS_UNAVAILABLE, commit: tip })]);
    const missing = hostGitleaks(join(tmp, 'no-such-gitleaks'));
    expect(await missing.version()).toBeNull();
  });

  const hasGitleaks = (() => {
    try {
      execFileSync('gitleaks', ['version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  })();
  it.runIf(hasGitleaks)('finds a planted fake AWS key with the real gitleaks, only in the new range', async () => {
    const first = await commit({ 'old.txt': `aws = ${AWS_OLD}\n` });
    const tip = await commit({ 'leak.txt': `aws = ${AWS}\n` });
    const bare = join(tmp, 'b.git');
    git('clone', '--quiet', '--bare', work, bare);
    const scan = await scanRange({ ...base, gitleaks: hostGitleaks(), repoDir: bare, tip, exclude: [first] });
    expect(scan.gitleaks).toMatch(/^gitleaks v\d/);
    expect(scan.findings).toEqual([
      expect.objectContaining({ kind: 'secret', rule: 'aws-access-token', file: 'leak.txt', commit: tip }),
    ]);
    expect(JSON.stringify(scan)).not.toContain(AWS);
  });

  it.runIf(hasGitleaks)('the real gitleaks: a marked fake key is allowed, the same key unmarked is not', async () => {
    const first = await commit({ 'a.txt': 'a' });
    const tip = await commit({
      'marked.ts': `const a = '${AWS}'; // ${MARK}\n`,
      'plain.ts': `const c = '${AWS}';\n`,
    });
    const bare = join(tmp, 'b.git');
    git('clone', '--quiet', '--bare', work, bare);
    const scan = await scanRange({ ...base, gitleaks: hostGitleaks(), repoDir: bare, tip, exclude: [first] });
    expect(scan.findings).toEqual([expect.objectContaining({ kind: 'secret', file: 'plain.ts', commit: tip })]);
    expect(scan.allowed).toBe(1);
  });

  it('names paths as they are: letters, quotes and tabs git would quote (VM-2282)', async () => {
    const first = await commit({ 'app.txt': 'one\n' });
    await commit({ 'küche/.env': 'A=1\n' });
    await commit({ 'größe.bin': Buffer.alloc(1024 * 1024 + 10, 2) });
    const tip = await commit({ 'schlüssel/a"b.pem': 'x\n', 'tab\there/.env': 'B=1\n', '\nline/.env': 'C=1\n' });
    const scan = await scanRange({ ...base, gitleaks: fakeGitleaks().runner, repoDir: work, tip, exclude: [first] });
    const files = (rule: string) => scan.findings.filter((f) => f.rule === rule).map((f) => f.file);
    // A name with control characters is shown on one line.
    expect(files(RULE_DENIED_PATH).sort()).toEqual(
      ['"\\nline/.env"', '"tab\\there/.env"', 'küche/.env', 'schlüssel/a"b.pem'].sort(),
    );
    expect(files(RULE_BLOB_SIZE)).toEqual(['größe.bin']);
    const env = scan.findings.find((f) => f.file === 'küche/.env')!;
    expect(env.fingerprint).toBe(`${git('-C', work, 'rev-parse', `${tip}~2`)}:küche/.env:${RULE_DENIED_PATH}`);
  });

  describe('merge commits (VM-2277)', () => {
    const TOKENS = ['tRv7LsW2nB', 'uSw8MtX3pC'].map((end) => ['gl', 'pat-', 'Zx81kQmP04', end].join(''));
    const as = (...args: string[]) => git('-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args);
    /** `work` merges the moved `main` (and more branches); `files` are written into the merge commit. */
    async function merge(
      files: Record<string, string>,
      opts: { main?: Record<string, string>; octopus?: boolean } = {},
    ) {
      await commit({ 'app.txt': 'one\n' });
      as('checkout', '--quiet', '-b', 'other');
      await commit({ 'other.txt': 'o\n' });
      as('checkout', '--quiet', '-b', 'work', 'main');
      await commit({ 'b.txt': 'b\n' });
      as('checkout', '--quiet', 'main');
      const main = await commit({ 'c.txt': 'c\n', ...opts.main });
      as('checkout', '--quiet', 'work');
      const heads = ['main', ...(opts.octopus ? ['other'] : [])];
      as('merge', '--quiet', '--no-commit', '--no-ff', ...heads);
      const tip = await commit(files, 'merge');
      expect(git('-C', work, 'rev-list', '--parents', '-1', tip).split(' ')).toHaveLength(2 + heads.length);
      return { tip, main };
    }
    const scan = (r: { tip: string; main: string }, gitleaks: GitleaksRunner, maxBlobBytes = base.maxBlobBytes) =>
      scanRange({ ...base, maxBlobBytes, gitleaks, repoDir: work, tip: r.tip, exclude: [r.main] });

    it.each([false, true])('finds a denied path and names a large file (octopus: %s)', async (octopus) => {
      const r = await merge({ '.env': 'A=1\n', 'dump.sql': 'x'.repeat(5000) }, { octopus, main: { 'm.pem': 'x' } });
      expect((await scan(r, fakeGitleaks().runner, 4096)).findings).toEqual([
        expect.objectContaining({ rule: RULE_DENIED_PATH, file: '.env', commit: r.tip }),
        expect.objectContaining({ rule: RULE_BLOB_SIZE, file: 'dump.sql', commit: r.tip }),
      ]);
    });

    it('a merge that changes nothing itself is not read again', async () => {
      const { runner, calls } = fakeGitleaks();
      expect((await scan(await merge({}), runner)).status).toBe('clean');
      expect(calls).toHaveLength(1);
    });

    it('drops what a parent has in the same file, keeps the rest once', async () => {
      const [old, fresh] = TOKENS as [string, string];
      // Reported decoded: no text holds the value, only the whole line tells that main has it.
      const r = await merge(
        { 'd.txt': `d\n${fresh}\n`, 'k.txt': `x\n${old} ${fresh}\n` },
        { main: { 'k.txt': `x\n${old}\n`, 'enc.txt': 'k=QUJD\n' } },
      );
      const row = (File: string, Secret: string, StartLine: number) => ({
        RuleID: 'x',
        File,
        Secret,
        StartLine,
        EndLine: StartLine,
        Commit: r.tip,
      });
      const rows = [row('k.txt', old, 2), row('enc.txt', 'decoded', 1), row('d.txt', fresh, 2), row('d.txt', fresh, 2)];
      rows.unshift(row('k.txt', fresh, 2)); // beside a known one on its line: the same fingerprint
      const { runner, calls } = fakeGitleaks((range) => (range.startsWith('-m ') ? rows : []));
      expect((await scan(r, runner)).findings).toEqual([
        expect.objectContaining({ rule: 'x', file: 'k.txt', line: 2, commit: r.tip }),
        expect.objectContaining({ rule: 'x', file: 'd.txt', line: 2, commit: r.tip }),
      ]);
      expect(calls[1]!.range).toBe(`-m --no-walk ${r.tip}`);
    });

    it.runIf(hasGitleaks).each([false, true])(
      'the real gitleaks: a new token is found, one from main is not (octopus: %s)',
      async (octopus) => {
        const [old, fresh] = TOKENS as [string, string];
        const main = { 'known.sh': `export TOKEN=${old}\n` };
        const files = { 'de ploy.sh': `#\nexport TOKEN=${fresh}\n`, 'ok.sh': `T=${fresh} # ${MARK}\n` };
        const r = await merge(files, { octopus, main });
        const result = await scan(r, hostGitleaks());
        expect(result.findings).toEqual([
          expect.objectContaining({ rule: 'gitlab-pat', file: 'de ploy.sh', line: 2, commit: r.tip }),
        ]);
        expect(result.allowed).toBe(1);
        expect(JSON.stringify(result)).not.toContain(fresh);
      },
    );
  });
});
