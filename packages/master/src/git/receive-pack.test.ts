// Pack parsing and push checks of agent pushes (task VM-806) on packs real git writes: deltas (in-pack and thin),
// ancestry, file names, blob size and secret shapes; thin packs refused and `no-thin` advertised (VM-1271).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constants, createDeflate, deflateSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import {
  boundaryCommits,
  checkPush,
  MAX_UNPACKED_BYTES,
  NON_FAST_FORWARD,
  parsePack,
  parseReceivePack,
  parseReportStatus,
  reaches,
  refusalResponse,
  reportRefusal,
  sizeText,
  withNoThin,
  ZERO_SHA,
} from './receive-pack.js';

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

const limits = { maxBlobBytes: 1 << 20 };
const packOf = (revs: string, thin = false) =>
  git(repo, ['pack-objects', '--stdout', '--revs', ...(thin ? ['--thin'] : [])], `${revs}\n`);

describe('parsePack (VM-806)', () => {
  it('resolves every object of a full pack, deltas included, to its real sha', async () => {
    const { objects, thin } = await parsePack(packOf(two), limits);
    expect(thin).toEqual([]);
    const all = text(repo, 'rev-list', '--objects', two)
      .split('\n')
      .map((l) => l.split(' ')[0]!);
    expect([...objects.keys()].sort()).toEqual([...all].sort());
    expect(reaches(objects, two, one)).toBe(true);
    expect(reaches(objects, one, two)).toBe(false);
  });

  it('a thin pack: the delta on an object the receiver has is named by its base', async () => {
    const { objects, thin } = await parsePack(packOf(`${two}\n^${one}`, true), limits);
    expect(objects.has(two)).toBe(true);
    expect(thin).toEqual([text(repo, 'rev-parse', `${one}:big.txt`)]);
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

  it('parses commands and capabilities; the own branch fast-forwards, everything else is named', async () => {
    const req = parseReceivePack(
      body([`${one} ${two} refs/heads/vibem/run-1`], 'report-status side-band-64k', packOf(`${two}\n^${one}`)),
    );
    expect(req.commands).toEqual([{ old: one, new: two, ref: 'refs/heads/vibem/run-1' }]);
    expect(req.capabilities).toContain('side-band-64k');
    expect((await checkPush(req, rules)).size).toBe(0);
    // The changed file's whole blob counts against the blob limit.
    expect([...(await checkPush(req, { ...rules, maxBlobBytes: 1000 })).values()][0]).toMatch(
      /big\.txt: .* over the blob limit/,
    );
    // The same push as a thin pack: its delta on the remote's blob cannot be judged (VM-1271).
    const thin = parseReceivePack(
      body([`${one} ${two} refs/heads/vibem/run-1`], 'report-status', packOf(`${two}\n^${one}`, true)),
    );
    expect([...(await checkPush(thin, rules)).values()][0]).toMatch(
      /^refused by the push checks: the pack has 1 thin delta .*git push --no-thin/,
    );
    // Only the node may save a rewritten branch beside it (VM-2283).
    const aside = parseReceivePack(
      body([`${ZERO_SHA} ${two} refs/heads/vibem/run-1-salvaged`], 'report-status', packOf(two)),
    );
    expect([...(await checkPush(aside, rules)).values()][0]).toMatch(/platform merge/);
    expect((await checkPush(aside, { ...rules, salvage: 'vibem/run-1-salvaged' })).size).toBe(0);
    // And commits made outside it (VM-2422).
    const stray = (name: string) =>
      parseReceivePack(body([`${ZERO_SHA} ${two} refs/heads/${name}`], 'report-status', packOf(two)));
    const node = { ...rules, salvage: 'vibem/run-1-salvaged' };
    expect((await checkPush(stray('vibem/run-1-salvaged-0123abcd'), node)).size).toBe(0);
    expect((await checkPush(stray('vibem/run-1-salvaged-0123abcd'), rules)).size).toBe(1);
    expect((await checkPush(stray('vibem/run-1-salvaged-main'), node)).size).toBe(1);
    const reverse = parseReceivePack(body([`${two} ${one} refs/heads/vibem/run-1`], 'report-status', packOf(one)));
    expect([...(await checkPush(reverse, rules)).values()][0]).toMatch(/non-fast-forward/);
    const del = parseReceivePack(body([`${two} ${ZERO_SHA} refs/heads/vibem/run-1`], 'report-status delete-refs'));
    expect([...(await checkPush(del, rules)).values()][0]).toMatch(/deleting/);
    const both = parseReceivePack(
      body(
        [`${ZERO_SHA} ${two} refs/heads/vibem/run-1`, `${one} ${two} refs/heads/main`],
        'report-status',
        packOf(two),
      ),
    );
    const refused = await checkPush(both, rules);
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

  it('a fast-forward through commits the remote has: boundary commits, and refs the upstream confirmed (VM-1999)', async () => {
    writeFileSync(join(repo, 'next.txt'), 'next\n');
    git(repo, ['add', 'next.txt']);
    git(repo, ['commit', '-q', '-m', 'three']);
    const three = text(repo, 'rev-parse', 'HEAD');
    git(repo, ['reset', '-q', '--hard', two]);
    // The client leaves `two` out (the remote has it): from `three` the pack stands on `two`, not on `one`.
    const { objects } = await parsePack(packOf(`${three}\n^${two}`), limits);
    expect(reaches(objects, three, one)).toBe(false);
    expect(boundaryCommits(objects, three)).toEqual([two]);
    // A push of a commit the remote already has: the pack is empty, the commit itself is the boundary.
    expect(boundaryCommits(new Map(), two)).toEqual([two]);
    const req = parseReceivePack(
      body([`${one} ${three} refs/heads/vibem/run-1`], 'report-status', packOf(`${three}\n^${two}`)),
    );
    expect([...(await checkPush(req, rules)).values()]).toEqual([NON_FAST_FORWARD]);
    const fastForward = new Set(['refs/heads/vibem/run-1']);
    expect((await checkPush(req, { ...rules, fastForward })).size).toBe(0);
    // Confirmed refs still get every other check.
    expect([...(await checkPush(req, { ...rules, fastForward, maxBlobBytes: 2 })).values()][0]).toMatch(
      /next\.txt: .* over the blob limit/,
    );
  });
});

describe('file names and secrets in pushes on a base the remote has (VM-1029, VM-1271)', () => {
  const pkt = (line: string) => `${(line.length + 4).toString(16).padStart(4, '0')}${line}`;
  const request = (old: string, head: string, pack: Buffer) =>
    parseReceivePack(
      Buffer.concat([Buffer.from(`${pkt(`${old} ${head} refs/heads/vibem/run-1\0report-status\n`)}0000`), pack]),
    );

  it('names a blob by its file when only part of a wide tree changed', async () => {
    const wide = join(tmp, 'wide');
    execFileSync('git', ['init', '-q', '-b', 'main', wide], { env });
    for (let i = 0; i < 60; i++)
      writeFileSync(join(wide, `module-${String(i).padStart(2, '0')}.ts`), `export const m${i} = ${i};\n`);
    git(wide, ['add', '.']);
    git(wide, ['commit', '-q', '-m', 'base']);
    const base = text(wide, 'rev-parse', 'HEAD');
    writeFileSync(join(wide, 'core.1234'), Buffer.alloc(10_000, 7));
    git(wide, ['add', '.']);
    git(wide, ['commit', '-q', '-m', 'core dump']);
    const dump = text(wide, 'rev-parse', 'HEAD');
    // What git pushes after the `no-thin` capability: the new root tree is in the pack (as a delta within it at most).
    const pack = git(wide, ['pack-objects', '--stdout', '--revs'], `${dump}\n^${base}\n`);
    expect((await parsePack(pack, limits)).thin).toEqual([]);
    const reason = [
      ...(await checkPush(request(base, dump, pack), { branch: 'vibem/run-1', maxBlobBytes: 4096 })).values(),
    ][0];
    expect(reason).toBe(
      'refused by the push checks: core.1234: 9.8 KiB is over the blob limit of 4.0 KiB (git.push_max_blob_mb)',
    );
  });

  // The bug hunt's repro (VM-1271): a dotenv file on main holds a multi-line key template (the BEGIN/END lines only),
  // a run commit fills in the body. As a thin delta only the body travels literally: the secret shape needs the header.
  it('a private key filled into a key template the remote has is refused, thin or not', async () => {
    const repo = join(tmp, 'template');
    execFileSync('git', ['init', '-q', '-b', 'main', repo], { env });
    mkdirSync(join(repo, 'deploy'));
    const begin = '-----BEGIN OPENSSH PRIVATE KEY-----';
    const end = '-----END OPENSSH PRIVATE KEY-----';
    const settings = Array.from({ length: 60 }, (_, i) => `SETTING_${i}=value number ${i} of the deploy configuration`);
    const file = (key: string) =>
      [...settings.slice(0, 30), `DEPLOY_KEY="${begin}`, key, `${end}"`, ...settings.slice(30)].join('\n') + '\n';
    writeFileSync(join(repo, 'deploy', '.env.deploy'), file('PASTE THE DEPLOY KEY HERE'));
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'template']);
    const base = text(repo, 'rev-parse', 'HEAD');
    const body = Array.from(
      { length: 6 },
      (_, i) => `b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW${i}`,
    ).join('\n');
    writeFileSync(join(repo, 'deploy', '.env.deploy'), file(body));
    git(repo, ['commit', '-q', '-am', 'fill in the key']);
    const head = text(repo, 'rev-parse', 'HEAD');
    const rules = { branch: 'vibem/run-1', maxBlobBytes: 1 << 20 };

    const full = git(repo, ['pack-objects', '--stdout', '--revs'], `${head}\n^${base}\n`);
    expect([...(await checkPush(request(base, head, full), rules)).values()][0]).toMatch(
      /^refused by the push checks: deploy\/\.env\.deploy: looks like a secret \(rule private-key\)\. A fake test value/,
    );
    const thinPack = git(repo, ['pack-objects', '--stdout', '--revs', '--thin'], `${head}\n^${base}\n`);
    expect((await parsePack(thinPack, limits)).thin.length).toBeGreaterThan(0); // the file really travels as a thin delta
    expect([...(await checkPush(request(base, head, thinPack), rules)).values()][0]).toMatch(/thin delta.*--no-thin/);
  });
});

describe('the memory a push check takes (VM-2278)', () => {
  const MiB = 1 << 20;
  const rules = { branch: 'vibem/run-1', maxBlobBytes: 50 * MiB };
  const sha = (type: string, data: Buffer) =>
    createHash('sha1').update(`${type} ${data.length}\0`).update(data).digest('hex');
  const header = (type: number, size: number) => {
    const out: number[] = [];
    let rest = Math.floor(size / 16);
    out.push((type << 4) | (size & 15) | (rest ? 0x80 : 0));
    for (; rest; rest = Math.floor(rest / 128)) out.push((rest & 0x7f) | (rest > 0x7f ? 0x80 : 0));
    return Buffer.from(out);
  };
  const varint = (n: number) => {
    const out: number[] = [];
    for (; n > 0x7f; n = Math.floor(n / 128)) out.push((n & 0x7f) | 0x80);
    return Buffer.from([...out, n]);
  };
  const entry = (type: number, data: Buffer, base?: string) =>
    Buffer.concat([header(type, data.length), Buffer.from(base ?? '', 'hex'), deflateSync(data)]);
  /** A blob of `size` zero bytes, built without holding it in memory. */
  const zeros = async (size: number) => {
    const deflate = createDeflate({ level: constants.Z_BEST_COMPRESSION });
    const parts: Buffer[] = [header(3, size)];
    deflate.on('data', (d: Buffer) => parts.push(d));
    const done = new Promise((r) => deflate.on('end', r));
    const chunk = Buffer.alloc(MiB);
    for (let left = size; left > 0; left -= MiB)
      if (!deflate.write(chunk.subarray(0, Math.min(left, MiB)))) await new Promise((r) => deflate.once('drain', r));
    deflate.end();
    await done;
    return Buffer.concat(parts);
  };
  const push = (entries: Buffer[], head = '1'.repeat(40)) => {
    const start = Buffer.from('PACK\0\0\0\x02\0\0\0\0', 'latin1');
    start.writeUInt32BE(entries.length, 8);
    const pack = Buffer.concat([start, ...entries]);
    const line = `${ZERO_SHA} ${head} refs/heads/${rules.branch}\0report-status`;
    return parseReceivePack(
      Buffer.concat([
        Buffer.from(`${(line.length + 4).toString(16).padStart(4, '0')}${line}0000`),
        pack,
        createHash('sha1').update(pack).digest(),
      ]),
    );
  };
  const reason = async (req: ReturnType<typeof push>, over: Partial<typeof rules> & { maxBytes?: number } = {}) =>
    [...(await checkPush(req, { ...rules, ...over })).values()][0];
  /** The highest memory use of this process so far, in MiB. */
  const peak = () => Math.round(process.resourceUsage().maxRSS / 1024);

  it('a small file passes, one over the limit is refused', async () => {
    const small = push([await zeros(MiB)]);
    expect(await reason(small)).toBeUndefined();
    expect(await reason(small, { maxBlobBytes: 1024 })).toContain('over the blob limit');
  });

  it('a file far over the blob limit is refused by name without taking its size in memory', async () => {
    const size = 256 * MiB;
    const hash = createHash('sha1').update(`blob ${size}\0`);
    for (let i = 0; i < 256; i++) hash.update(Buffer.alloc(MiB));
    const tree = Buffer.concat([Buffer.from('100644 core.1234\0'), hash.digest()]);
    const commit = Buffer.from(`tree ${sha('tree', tree)}\nauthor t <t> 0 +0000\ncommitter t <t> 0 +0000\n\nx\n`);
    const req = push([entry(1, commit), entry(2, tree), await zeros(size)], sha('commit', commit));
    expect(req.pack!.length).toBeLessThan(MiB);
    const before = peak();
    expect(await reason(req)).toBe(
      'refused by the push checks: core.1234: 256.0 MiB is over the blob limit of 50.0 MiB (git.push_max_blob_mb)',
    );
    expect(peak() - before).toBeLessThan(64);
  }, 60_000);

  it('many files under the limit are held one at a time', async () => {
    const file = await zeros(16 * MiB);
    const req = push(Array.from({ length: 24 }, () => file));
    const before = peak();
    expect(await reason(req)).toBeUndefined();
    expect(peak() - before).toBeLessThan(160); // 384 MiB together
  }, 60_000);

  it('a delta whose result is over the limit is refused for its size, held or not', async () => {
    const base = Buffer.alloc(60_000, 'a');
    const copies = Buffer.concat(Array.from({ length: 4 }, () => Buffer.from([0x80 | 0x30, 0x60, 0xea]))); // 60 000 each
    const delta = Buffer.concat([varint(60_000), varint(240_000), copies]);
    const of = (d: Buffer) => push([entry(3, base), entry(7, d, sha('blob', base))]);
    const result = sha('blob', Buffer.alloc(240_000, 'a')).slice(0, 12);
    expect(await reason(of(delta))).toBeUndefined();
    expect(await reason(of(delta), { maxBlobBytes: 100_000 })).toMatch(
      new RegExp(`^refused by the push checks: blob ${result} .*: 234 KiB is over the blob limit`),
    );
    // A delta that is itself over the limit is not applied; the file it changes is named.
    const literal = Buffer.concat(
      Array.from({ length: 1000 }, () => Buffer.concat([Buffer.from([120]), Buffer.alloc(120, 'b')])),
    );
    const large = of(Buffer.concat([varint(60_000), varint(120_000), literal]));
    expect(await reason(large, { maxBlobBytes: 100_000 })).toMatch(
      new RegExp(`another version of blob ${sha('blob', base).slice(0, 12)} .*: 117 KiB is over the blob limit`),
    );
  });

  it('a change to a file over the limit is refused for that file, not as a thin pack', async () => {
    const base = Buffer.alloc(200_000, 'a');
    const delta = Buffer.concat([varint(200_000), varint(1), Buffer.from([1, 98])]);
    const req = push([entry(3, base), entry(7, delta, sha('blob', base))]);
    expect(await reason(req, { maxBlobBytes: 100_000 })).toMatch(/195 KiB is over the blob limit/);
  });

  it('wrong sizes, unpacked trees over the budget and packs that unpack to too much are refused', async () => {
    const data = deflateSync(Buffer.alloc(5000));
    const lies = (type: number, size: number) => push([Buffer.concat([header(type, size), data])]);
    await expect(reason(lies(3, 100))).rejects.toThrow();
    await expect(reason(lies(3, 6000))).rejects.toThrow('object size mismatch');
    await expect(reason(lies(3, 6000), { maxBlobBytes: 1000 })).rejects.toThrow('object size mismatch');
    await expect(reason(lies(3, 4000), { maxBlobBytes: 1000 })).rejects.toThrow('object size mismatch');
    await expect(reason(lies(2, 60 * MiB), { maxBytes: MiB })).rejects.toThrow('needs more than 50.0 MiB unpacked');
    await expect(reason(lies(3, MAX_UNPACKED_BYTES + 1))).rejects.toThrow('over the blob limit of 50.0 MiB');
    const short = Buffer.concat([varint(3), varint(1000), Buffer.from([0x90, 200])]);
    await expect(
      reason(push([entry(3, Buffer.from('abc')), entry(7, short, sha('blob', Buffer.from('abc')))])),
    ).rejects.toThrow('delta out of range');
  });

  it('resolves branching and chained deltas of a long history to the real shas', async () => {
    const dir = join(tmp, 'history');
    execFileSync('git', ['init', '-q', '-b', 'main', dir], { env });
    const lines = Array.from({ length: 3000 }, (_, i) => `${i} ${createHash('md5').update(`${i}`).digest('hex')}`);
    for (let v = 0; v < 12; v++) {
      lines[v * 200] = `version ${v}`;
      writeFileSync(join(dir, 'a.txt'), lines.join('\n'));
      writeFileSync(join(dir, `copy-${v}.txt`), [...lines, `copy ${v}`].join('\n'));
      git(dir, ['add', '.']);
      git(dir, ['commit', '-q', '-m', `v${v}`]);
    }
    const all = text(dir, 'rev-list', '--objects', 'HEAD')
      .split('\n')
      .map((l) => l.split(' ')[0]!)
      .sort();
    for (const offsets of [['--delta-base-offset'], []]) {
      const pack = git(dir, ['pack-objects', '--stdout', '--revs', ...offsets], 'HEAD\n');
      const { objects, thin } = await parsePack(pack, limits);
      expect(thin).toEqual([]);
      expect([...objects.keys()].sort()).toEqual(all);
    }
  });
});

describe('withNoThin (VM-1271)', () => {
  const pkt = (line: string) => `${(line.length + 4).toString(16).padStart(4, '0')}${line}`;
  const sha = 'a'.repeat(40);

  it('adds no-thin to the first ref line of a smart-HTTP and of a plain advertisement', () => {
    const refs = `${pkt(`${sha} refs/heads/main\0report-status delete-refs side-band-64k agent=git/2.39\n`)}${pkt(`${sha} refs/heads/x\n`)}0000`;
    const http = Buffer.from(`${pkt('# service=git-receive-pack\n')}0000${refs}`);
    const out = withNoThin(http).toString();
    expect(out).toBe(
      `${pkt('# service=git-receive-pack\n')}0000${pkt(`${sha} refs/heads/main\0report-status delete-refs side-band-64k agent=git/2.39 no-thin\n`)}${pkt(`${sha} refs/heads/x\n`)}0000`,
    );
    const empty = `${pkt(`${ZERO_SHA} capabilities^{}\0report-status\n`)}0000`;
    expect(withNoThin(Buffer.from(empty)).toString()).toBe(
      `${pkt(`${ZERO_SHA} capabilities^{}\0report-status no-thin\n`)}0000`,
    );
    expect(withNoThin(Buffer.from(`${pkt('version 1\n')}${empty}`)).toString()).toContain('report-status no-thin\n');
  });

  it('leaves an advertisement that already says no-thin, or has no capabilities, as it is', () => {
    for (const adv of [
      `${pkt(`${sha} refs/heads/main\0no-thin report-status\n`)}0000`,
      `${pkt(`${sha} refs/heads/main\n`)}0000`,
      'not a pkt-line',
    ])
      expect(withNoThin(Buffer.from(adv)).toString()).toBe(adv);
  });

  it('sizes read as bytes, KiB or MiB', () => {
    expect([sizeText(512), sizeText(4096), sizeText(20_000), sizeText(5 * 1048576)]).toEqual([
      '512 B',
      '4.0 KiB',
      '20 KiB',
      '5.0 MiB',
    ]);
  });
});

describe('parseReportStatus / reportRefusal (VM-1996)', () => {
  const pkt = (d: Buffer | string) => {
    const b = Buffer.from(d);
    return Buffer.concat([Buffer.from((b.length + 4).toString(16).padStart(4, '0')), b]);
  };
  const FLUSH = Buffer.from('0000');
  const lines = (...l: string[]) => Buffer.concat([...l.map((x) => pkt(`${x}\n`)), FLUSH]);
  const band = (n: number, data: Buffer | string) => pkt(Buffer.concat([Buffer.from([n]), Buffer.from(data)]));

  it('reads a plain report: every ref ok, or a ng ref with its reason', () => {
    const ok = parseReportStatus(lines('unpack ok', 'ok refs/heads/a'), false)!;
    expect(ok).toEqual({ unpack: 'ok', refs: [{ ref: 'refs/heads/a', ok: true }] });
    expect(reportRefusal(ok)).toBeNull();
    const ng = parseReportStatus(lines('unpack ok', 'ng refs/heads/a pre-receive hook declined'), false)!;
    expect(ng.refs).toEqual([{ ref: 'refs/heads/a', ok: false, reason: 'pre-receive hook declined' }]);
    expect(reportRefusal(ng)).toBe('the upstream refused the push (refs/heads/a: pre-receive hook declined)');
  });

  it('demuxes side-band: progress on band 2 is skipped, the report may be split over band-1 packets', () => {
    const report = lines('unpack ok', 'ng refs/heads/a GH013: Repository rule violations found');
    const answer = Buffer.concat([
      band(2, 'remote: checking\n'),
      band(1, report.subarray(0, 7)),
      band(1, report.subarray(7)),
      FLUSH,
    ]);
    const got = parseReportStatus(answer, true)!;
    expect(reportRefusal(got)).toMatch(/refs\/heads\/a: GH013/);
  });

  it('a failed unpack and a fatal band-3 error are refusals; an answer without a report tells nothing', () => {
    expect(
      reportRefusal(
        parseReportStatus(lines('unpack index-pack abnormal exit', 'ng refs/heads/a unpacker error'), false)!,
      ),
    ).toMatch(/unpack index-pack abnormal exit; refs\/heads\/a: unpacker error/);
    const fatal = parseReportStatus(Buffer.concat([band(3, 'disk full'), FLUSH]), true)!;
    expect(reportRefusal(fatal)).toMatch(/disk full/);
    expect(parseReportStatus(Buffer.from('not pkt lines'), false)).toBeNull();
    expect(parseReportStatus(Buffer.from('0000'), true)).toBeNull();
  });
});
