// Node transcript spool (task 39): seqs, ack trimming, persistence across node restarts, cleanup of closed runs.
import { appendFile, chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TRANSCRIPT_LINE_MAX } from '@vibem/shared';
import { EVENT_STRING_MAX, TranscriptSpool, capStrings } from './spool.js';

let dir: string;
const RUN = '01JABCDEFGHJKMNPQRSTVWXYZ0';
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vibem-spool-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('TranscriptSpool', () => {
  it('keeps the spool private regardless of umask and pre-existing modes (task 243)', async () => {
    await chmod(dir, 0o755);
    await writeFile(join(dir, `${RUN}.jsonl`), '', { mode: 0o644 });
    const old = process.umask(0o022);
    try {
      const spool = new TranscriptSpool(dir);
      await spool.append(RUN, 'secret output', []);
      await spool.ack(RUN, 1);
      const other = '01JABCDEFGHJKMNPQRSTVWXYZ1';
      await spool.append(other, 'x', []);
      await spool.close(other);
    } finally {
      process.umask(old);
    }
    const mode = async (p: string) => (await stat(p)).mode & 0o777;
    expect(await mode(dir)).toBe(0o700);
    for (const f of await readdir(dir)) expect(await mode(join(dir, f)), f).toBe(0o600);
  });

  it('assigns consecutive seqs, keeps unacknowledged entries and trims on ack', async () => {
    const spool = new TranscriptSpool(dir, () => new Date('2026-11-25T10:00:00Z'));
    for (let i = 1; i <= 3; i++) await spool.append(RUN, `l${i}`, [{ kind: 'text', text: `t${i}` }]);
    expect(await spool.pendingRuns()).toEqual([
      { runId: RUN, entries: [1, 2, 3].map((seq) => expect.objectContaining({ seq, line: `l${seq}` })) },
    ]);
    await spool.ack(RUN, 2);
    expect((await spool.pendingRuns())[0]!.entries.map((e) => e.seq)).toEqual([3]);
    expect((await readFile(join(dir, `${RUN}.ack`), 'utf8')).trim()).toBe('2');
  });

  it('survives a node restart: unacknowledged entries are replayed, seqs continue, a torn line is dropped', async () => {
    const a = new TranscriptSpool(dir);
    for (let i = 1; i <= 4; i++) await a.append(RUN, `l${i}`, []);
    await a.ack(RUN, 1);
    await appendFile(join(dir, `${RUN}.jsonl`), '{"seq":5,"at":"2026'); // crash mid-write
    const b = new TranscriptSpool(dir);
    await b.load();
    expect((await b.pendingRuns())[0]!.entries.map((e) => e.seq)).toEqual([2, 3, 4]);
    expect((await b.append(RUN, 'l5', [])).seq).toBe(5);
  });

  it('deletes a closed run once everything is acknowledged (also after a restart)', async () => {
    const a = new TranscriptSpool(dir);
    await a.append(RUN, 'l1', []);
    await a.append(RUN, 'l2', []);
    await a.close(RUN);
    expect((await readdir(dir)).sort()).toEqual([`${RUN}.closed`, `${RUN}.jsonl`]);
    const b = new TranscriptSpool(dir);
    await b.load();
    await b.ack(RUN, 2);
    expect(await readdir(dir)).toEqual([]);
    expect(await b.pendingRuns()).toEqual([]);
    await expect(b.append('../x', 'l', [])).rejects.toThrow(/invalid run id/);
  });

  it('runs left by a crashed node process count as closed: acked ones go at load, others after the ack (task 274)', async () => {
    const other = '01JABCDEFGHJKMNPQRSTVWXYZ1';
    const a = new TranscriptSpool(dir);
    await a.append(RUN, 'l1', []);
    await a.ack(RUN, 1); // fully acked, never closed (the process died mid-run)
    await a.append(other, 'l1', []);
    await a.append(other, 'l2', []);
    await a.ack(other, 1);
    const b = new TranscriptSpool(dir);
    await b.load();
    expect((await readdir(dir)).sort()).toEqual([`${other}.ack`, `${other}.closed`, `${other}.jsonl`]);
    expect((await b.pendingRuns()).map((r) => r.runId)).toEqual([other]);
    await b.ack(other, 2);
    expect(await readdir(dir)).toEqual([]);
  });

  it('a run the restarted node re-adopts (VM-1661) stays open: its next lines continue the seq, also when all was acked', async () => {
    const a = new TranscriptSpool(dir);
    await a.append(RUN, 'l1', []);
    await a.append(RUN, 'l2', []);
    await a.ack(RUN, 2); // fully acked, never closed: the process died while the session ran on
    const b = new TranscriptSpool(dir);
    b.reopen(RUN); // before the first load, as the node does
    await b.load();
    expect((await b.append(RUN, 'l3', [])).seq).toBe(3);
    expect(await readdir(dir)).not.toContain(`${RUN}.closed`);
    // After a load that closed it (a late reopen): open again, the marker goes.
    const c = new TranscriptSpool(dir);
    await c.load();
    expect(await readdir(dir)).toContain(`${RUN}.closed`);
    c.reopen(RUN);
    expect((await c.append(RUN, 'l4', [])).seq).toBe(4);
    await c.ack(RUN, 4);
    expect(await readdir(dir)).not.toContain(`${RUN}.closed`);
    expect(await readdir(dir)).toContain(`${RUN}.jsonl`);
  });

  it('cuts overlong lines', async () => {
    const spool = new TranscriptSpool(dir);
    const e = await spool.append(RUN, 'x'.repeat(300 * 1024), []);
    expect(e.line.length).toBe(256 * 1024);
  });
  // Task 219: load() marks the spool loaded before its awaits finish, so an append() racing the first load (the
  // reconnect replay vs. live run output) is overwritten by the disk state → lost/duplicate seqs (transcript.e2e flake).
  it('an append racing the first load keeps consecutive seqs and every entry (task 219)', async () => {
    const spool = new TranscriptSpool(dir);
    const loading = spool.load(); // replay after welcome
    const seqs: number[] = [];
    for (let i = 1; i <= 5; i++) seqs.push((await spool.append(RUN, `l${i}`, [])).seq);
    await loading;
    expect(seqs).toEqual([1, 2, 3, 4, 5]);
    expect(spool.lastSeq(RUN)).toBe(5);
    expect((await spool.pendingRuns())[0]!.entries.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    const onDisk = (await readFile(join(dir, `${RUN}.jsonl`), 'utf8'))
      .trim()
      .split('\n')
      .map((l) => (JSON.parse(l) as { seq: number }).seq);
    expect(onDisk).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('session secrets in the spool (task 214)', () => {
  it('redacts registered values from lines and events before writing, also across the line limit', async () => {
    const spool = new TranscriptSpool(dir);
    const runId = '01JRUN00000000000000000000';
    const secret = 'sk-session-value-123456';
    spool.setSecrets(runId, [secret]);
    await spool.append(runId, `token=${secret}`, [{ kind: 'text', text: `uses ${secret}`, nested: [secret] }]);
    // The secret straddles TRANSCRIPT_LINE_MAX: no prefix of it may survive the cut.
    await spool.append(runId, `${'x'.repeat(TRANSCRIPT_LINE_MAX - 5)}${secret}`, []);
    const disk = await readFile(join(dir, `${runId}.jsonl`), 'utf8');
    expect(disk).not.toContain(secret);
    expect(disk).not.toContain(secret.slice(0, 5));
    expect(disk).toContain('token=[REDACTED]');
    expect(disk).toContain('"nested":["[REDACTED]"]');
    // A JSON line holds a value escaped (VM-2280).
    const quoted = 'pa"ss\\word-4711'; // secret-scan: allow (fake)
    spool.setSecrets(runId, [quoted]);
    const json = await spool.append(runId, JSON.stringify({ out: `<${quoted}>` }), []);
    expect(JSON.parse(json.line)).toEqual({ out: '<[REDACTED]>' });
    // Another run is not affected; a closed run forgets its values.
    await spool.append('01JRUN00000000000000000001', 'plain sk-session', []);
    expect(await readFile(join(dir, '01JRUN00000000000000000001.jsonl'), 'utf8')).toContain('plain sk-session');
    await spool.close(runId);
    await spool.append(runId, secret, []);
    expect(await readFile(join(dir, `${runId}.jsonl`), 'utf8')).toContain(secret);
  });

  it('a resumed run continues after the seq the master stores and is open again (task 360)', async () => {
    const spool = new TranscriptSpool(dir);
    await spool.append(RUN, 'one', []);
    await spool.ack(RUN, 1);
    await spool.close(RUN);
    expect(await readdir(dir)).toEqual([]);
    await spool.continueFrom(RUN, 7);
    const entry = await spool.append(RUN, 'resumed', []);
    expect(entry.seq).toBe(8);
    expect(await spool.pendingRuns()).toEqual([{ runId: RUN, entries: [entry] }]);
    // After a node restart the spool reads the continued numbering back.
    const again = new TranscriptSpool(dir);
    await again.load();
    expect(again.lastSeq(RUN)).toBe(8);
  });
});

describe('bounded memory (task VM-592)', () => {
  const big = (i: number) => `{"type":"user","n":${i},"out":"${'z'.repeat(100_000)}"}`;

  it('keeps unacknowledged entries in memory only up to its budget; the rest is read back from the file', async () => {
    const spool = new TranscriptSpool(dir, undefined, { memoryBytes: 1024 * 1024 });
    for (let i = 1; i <= 40; i++) await spool.append(RUN, big(i), [{ kind: 'text', text: `t${i}` }]);
    // ~4 MB of entries, never acknowledged: at most the budget stays in memory.
    expect(spool.memoryBytes).toBeLessThanOrEqual(1024 * 1024);
    expect(spool.memoryBytes).toBeGreaterThan(0);
    const all = (await spool.pendingRuns())[0]!.entries;
    expect(all.map((e) => e.seq)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    expect(all[0]).toMatchObject({ line: big(1), events: [{ kind: 'text', text: 't1' }] });
    // Batches by count and bytes (at least one entry), from disk and from memory alike.
    expect((await spool.pendingAfter(RUN, 0, { maxEntries: 3 })).map((e) => e.seq)).toEqual([1, 2, 3]);
    expect((await spool.pendingAfter(RUN, 4, { maxBytes: 250_000 })).map((e) => e.seq)).toEqual([5, 6]);
    expect((await spool.pendingAfter(RUN, 38, { maxBytes: 1 })).map((e) => e.seq)).toEqual([39]);
    const size = spool.unackedBytes(RUN, 40);
    expect(size).toBeGreaterThan(40 * 100_000);
    expect(spool.unackedBytes(RUN, 10)).toBeLessThan(size / 3);
    await spool.ack(RUN, 30);
    expect((await spool.pendingRuns())[0]!.entries.map((e) => e.seq)).toEqual([31, 32, 33, 34, 35, 36, 37, 38, 39, 40]);
    expect(spool.unackedBytes(RUN, 30)).toBe(0);
    await spool.close(RUN);
    await spool.ack(RUN, 40);
    expect(spool.memoryBytes).toBe(0);
    expect(await readdir(dir)).toEqual([]);
  });

  it('cuts long strings in events; entries in memory are copies, not slices of the raw line', async () => {
    const spool = new TranscriptSpool(dir);
    const content = 'c'.repeat(EVENT_STRING_MAX + 10);
    const e = await spool.append(RUN, 'w', [{ kind: 'tool', name: 'Write', input: { file_path: 'a', content } }]);
    expect((e.events[0] as unknown as { input: { content: string } }).input.content).toBe(
      `${'c'.repeat(EVENT_STRING_MAX)}…`,
    );
    expect(capStrings({ a: ['xyz', 1, null] }, 2)).toEqual({ a: ['xy…', 1, null] });
  });

  it('a restart reads offsets only, replays from the file and truncates a torn line before appending', async () => {
    const a = new TranscriptSpool(dir);
    for (let i = 1; i <= 5; i++) await a.append(RUN, `l${i}`, []);
    await a.ack(RUN, 2);
    await appendFile(join(dir, `${RUN}.jsonl`), '{"seq":6,"at":"2026'); // crash mid-write
    const b = new TranscriptSpool(dir);
    await b.load();
    expect(b.memoryBytes).toBe(0);
    expect((await b.pendingAfter(RUN, 0)).map((e) => e.line)).toEqual(['l3', 'l4', 'l5']);
    expect((await b.append(RUN, 'l6', [])).seq).toBe(6);
    // The torn line is gone: a later restart reads every entry.
    const c = new TranscriptSpool(dir);
    await c.load();
    expect((await c.pendingAfter(RUN, 0)).map((e) => e.seq)).toEqual([3, 4, 5, 6]);
  });
});
