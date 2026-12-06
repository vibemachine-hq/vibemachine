// Pack parsing and push checks of agent pushes (task VM-806) on packs real git writes: deltas (in-pack and thin),
// ancestry, file names, blob size and secret shapes.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { checkPush, parsePack, parseReceivePack, reaches, refusalResponse, ZERO_SHA } from './receive-pack.js';

const tmp = mkdtempSync(join(tmpdir(), 'vibem-receive-pack-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const git = (cwd: string, args: string[], input?: string | Buffer) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { env, input });
const text = (cwd: string, ...args: string[]) => git(cwd, args).toString().trim();

const repo = join(tmp, 'r');
execFileSync('git', ['init', '-q', '-b', 'main', repo], { env });
const big = Array.from({ length: 2000 }, (_, i) => `line ${i} of a file that compresses well as a delta`).join('\n');
writeFileSync(join(repo, 'big.txt'), `${big}\n`);
git(repo, ['add', '.']);
git(repo, ['commit', '-q', '-m', 'one']);
const one = text(repo, 'rev-parse', 'HEAD');
writeFileSync(join(repo, 'big.txt'), `${big}\nchanged\n`);
git(repo, ['commit', '-q', '-am', 'two']);
const two = text(repo, 'rev-parse', 'HEAD');

const packOf = (revs: string, thin = false) =>
  git(repo, ['pack-objects', '--stdout', '--revs', ...(thin ? ['--thin'] : [])], `${revs}\n`);

describe('parsePack (VM-806)', () => {
  it('resolves every object of a full pack, deltas included, to its real sha', () => {
    const { objects, thin } = parsePack(packOf(two));
    expect(thin).toEqual([]);
    const all = text(repo, 'rev-list', '--objects', two)
      .split('\n')
      .map((l) => l.split(' ')[0]!);
    expect([...objects.keys()].sort()).toEqual([...all].sort());
    expect(reaches(objects, two, one)).toBe(true);
    expect(reaches(objects, one, two)).toBe(false);
  });

  it('a thin pack: the delta on an object the receiver has is known by its size and inserts', () => {
    const { objects, thin } = parsePack(packOf(`${two}\n^${one}`, true));
    expect(objects.has(two)).toBe(true);
    expect(thin.length).toBeGreaterThan(0);
    expect(thin.some((t) => t.inserts.toString().includes('changed'))).toBe(true);
    expect(reaches(objects, two, one)).toBe(true);
  });
});

describe('checkPush (VM-806)', () => {
  const body = (cmds: string[], caps: string, pack?: Buffer) => {
    const pkt = (s: string) => `${(s.length + 4).toString(16).padStart(4, '0')}${s}`;
    const lines = cmds.map((c, i) => pkt(i === 0 ? `${c}\0${caps}\n` : `${c}\n`)).join('');
    return Buffer.concat([Buffer.from(`${lines}0000`), pack ?? Buffer.alloc(0)]);
  };
  const rules = { branch: 'vibem/run-1', maxBlobBytes: 1 << 20 };

  it('parses commands and capabilities; the own branch fast-forwards, everything else is named', () => {
    const req = parseReceivePack(
      body([`${one} ${two} refs/heads/vibem/run-1`], 'report-status side-band-64k', packOf(`${two}\n^${one}`, true)),
    );
    expect(req.commands).toEqual([{ old: one, new: two, ref: 'refs/heads/vibem/run-1' }]);
    expect(req.capabilities).toContain('side-band-64k');
    expect(checkPush(req, rules).size).toBe(0);
    // The thin delta's result size counts against the blob limit.
    expect([...checkPush(req, { ...rules, maxBlobBytes: 1000 }).values()][0]).toMatch(/over the blob limit/);
    const reverse = parseReceivePack(body([`${two} ${one} refs/heads/vibem/run-1`], 'report-status', packOf(one)));
    expect([...checkPush(reverse, rules).values()][0]).toMatch(/non-fast-forward/);
    const del = parseReceivePack(body([`${two} ${ZERO_SHA} refs/heads/vibem/run-1`], 'report-status delete-refs'));
    expect([...checkPush(del, rules).values()][0]).toMatch(/deleting/);
    const both = parseReceivePack(
      body(
        [`${ZERO_SHA} ${two} refs/heads/vibem/run-1`, `${one} ${two} refs/heads/main`],
        'report-status',
        packOf(two),
      ),
    );
    const refused = checkPush(both, rules);
    expect(refused.get('refs/heads/main')).toMatch(/platform merge/);
    // git's report: unpack ok, ng per ref (side-band: band 1 report, band 2 the reason).
    const plain = refusalResponse(both, refused).toString();
    expect(plain).toContain('unpack ok');
    expect(plain).toContain('ng refs/heads/main only refs/heads/vibem/run-1');
    expect(plain).toContain('ng refs/heads/vibem/run-1 refused with the other refs');
    const banded = refusalResponse({ ...both, capabilities: ['side-band-64k'] }, refused);
    expect(banded.subarray(4, 5)[0]).toBe(2);
    expect(banded.toString()).toContain('ng refs/heads/main');
  });
});
