// Transcript storage and ingestion (task 39): seq dedup/gaps, redaction, session_ref, file store gzip, route scopes.
import { appendFileSync, existsSync, readdirSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunTranscript, TranscriptEntry } from '@vibem/shared';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { Redactor } from '../redact.js';
import { FileTranscriptStore, MemoryTranscriptStore, TranscriptService } from './index.js';
import { ACTIVITIES_KEPT } from './service.js';

let db: MasterDatabase;
let tmp: string;
beforeEach(async () => {
  db = memoryDb();
  tmp = await mkdtemp(join(tmpdir(), 'vibem-transcripts-'));
});
afterEach(async () => {
  db.close();
  await rm(tmp, { recursive: true, force: true });
});

const entry = (seq: number, events: { kind: string; [k: string]: unknown }[] = [], line = `line ${seq}`) =>
  ({ seq, at: '2026-11-25T10:00:00.000Z', line, events }) satisfies TranscriptEntry;

function fixture() {
  const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64', vibem_version: '0.0.0' } as never);
  const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
  const run = db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    node_id: node.id,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running', // a live run (VM-1277: queued runs end when the master starts)
  });
  return { node, project, run };
}

describe('TranscriptService.ingest', () => {
  it('stores consecutive seqs once: replays are skipped, the ack is the last stored seq', () => {
    const { node, run } = fixture();
    const store = new MemoryTranscriptStore();
    const svc = new TranscriptService({ repos: db.repos, store });
    expect(svc.ingest(node.id, run.id, [entry(1), entry(2)])).toBe(2);
    expect(svc.ingest(node.id, run.id, [entry(1), entry(2), entry(3)])).toBe(3); // replay overlapping the stored
    expect(svc.ingest(node.id, run.id, [entry(3), entry(4)])).toBe(4);
    expect(store.read(run.id, 0, 100).map((e) => e.seq)).toEqual([1, 2, 3, 4]);
  });

  it('goes on after entries that are gone, one error entry in their place, reported once per run (VM-2430)', () => {
    const { node, run } = fixture();
    const store = new MemoryTranscriptStore();
    const raised: string[] = [];
    const health = { raise: (i: { key: string }) => (raised.push(i.key), { item: {} as never, created: true }) };
    const svc = new TranscriptService({ repos: db.repos, store, health });
    svc.ingest(node.id, run.id, [entry(1, [{ kind: 'tool', name: 'Bash' }])]);
    svc.activity(run.id);
    expect(svc.ingest(node.id, run.id, [entry(5), entry(6, [{ kind: 'tool', name: 'Read' }])])).toBe(6);
    expect(svc.ingest(node.id, run.id, [entry(8)])).toBe(8);
    expect(store.read(run.id, 0, 100).map((e) => [e.seq, e.line])).toEqual([
      [1, 'line 1'],
      [2, ''],
      [5, 'line 5'],
      [6, 'line 6'],
      [7, ''],
      [8, 'line 8'],
    ]);
    const errors = svc.read(run.id).items.flatMap((i) => ('events' in i ? i.events : []));
    expect(errors.filter((e) => e.kind === 'error').map((e) => (e as { message?: unknown }).message)).toEqual([
      'transcript entries 2 to 4 lost: the master could not keep them',
      'transcript entry 7 lost: the master could not keep them',
    ]);
    expect(svc.activity(run.id).last_tool?.name).toBe('Read');
    expect(raised).toEqual([`transcript-entry-dropped:${run.id}`]);
  });

  it("drops entries of unknown runs and of another node's run, acknowledging them", () => {
    const { run } = fixture();
    const other = db.repos.nodes.create({ name: 'x86', arch: 'amd64', vibem_version: '0.0.0' } as never);
    const store = new MemoryTranscriptStore();
    const svc = new TranscriptService({ repos: db.repos, store });
    expect(svc.ingest(other.id, run.id, [entry(1), entry(2)])).toBe(2);
    expect(svc.ingest(other.id, '01JZZZZZZZZZZZZZZZZZZZZZZZ', [entry(7)])).toBe(7);
    expect(store.lastSeq(run.id)).toBe(0);
  });

  it('redacts secrets, sets session_ref and transcript_ref, publishes nothing without a bus', () => {
    const { node, run } = fixture();
    const redactor = new Redactor();
    redactor.addSecret('hunter2-secret');
    const store = new MemoryTranscriptStore();
    const svc = new TranscriptService({ repos: db.repos, store, redact: (t) => redactor.redactString(t) });
    svc.ingest(node.id, run.id, [
      entry(1, [{ kind: 'session', sessionId: 'sess-1' }]),
      entry(2, [{ kind: 'text', text: 'the password is hunter2-secret' }], 'raw hunter2-secret'),
    ]);
    const [, second] = store.read(run.id, 0, 10);
    expect(JSON.stringify(second)).not.toContain('hunter2-secret');
    expect(db.repos.runs.get(run.id)).toMatchObject({ session_ref: 'sess-1', transcript_ref: `memory:${run.id}` });
  });

  it('redacts string by string: secrets next to escapes, with quotes, backslashes or unicode never break the entry (VM-630)', () => {
    const { node, run } = fixture();
    const redactor = new Redactor();
    // Each would have split an escape sequence of the serialized JSON (`\n`, `\t`, `\u0001`, `\"`, `\\`), or names
    // a key of the events' JSON text.
    const secrets = ['nhunter22', 'tabsecret9', '01abcdef12', 'quo"te-secret', 'back\\slash-secret', '"kind":"text"'];
    for (const v of secrets) redactor.addSecret(v);
    const store = new MemoryTranscriptStore();
    const svc = new TranscriptService({ repos: db.repos, store, redact: (t) => redactor.redactString(t) });
    const texts = [
      'line\nhunter22',
      'col\ttabsecret9',
      '\u0001abcdef12',
      'say quo"te-secret now',
      'path back\\slash-secret',
      'json {"kind":"text"}',
    ];
    const events = [
      { kind: 'text', text: texts[0] },
      { kind: 'tool_use', name: 'Bash', input: { command: texts[1], args: [texts[2], 3, null, true] } },
      { kind: 'tool_result', output: texts[3] },
      { kind: 'text', text: texts[4] },
      { kind: 'text', text: texts[5] },
    ];
    expect(svc.ingest(node.id, run.id, [entry(1, events, JSON.stringify(events))])).toBe(1);
    const [stored] = store.read(run.id, 0, 10);
    // No string holds a secret any more; structure, keys and non-string values survive.
    expect(stored!.events).toEqual([
      { kind: 'text', text: 'line\nhunter22' }, // the serialized `\n` + `hunter22` is no secret
      {
        kind: 'tool_use',
        name: 'Bash',
        input: { command: 'col\t[REDACTED]', args: ['\u0001abcdef12', 3, null, true] },
      },
      { kind: 'tool_result', output: 'say [REDACTED] now' },
      { kind: 'text', text: 'path [REDACTED]' },
      { kind: 'text', text: 'json {[REDACTED]}' },
    ]);
    // The raw line is one string and redacted as such (it is never parsed back).
    expect(stored!.line).not.toContain('tabsecret9');
    for (const part of ['te-secret', 'slash-secret']) expect(stored!.line).not.toContain(part);
  });

  it('stores an entry that cannot be redacted as one error event, acks it and reports it once (VM-630)', () => {
    const { node, run } = fixture();
    const store = new MemoryTranscriptStore();
    const raised: string[] = [];
    const logged: string[] = [];
    const svc = new TranscriptService({
      repos: db.repos,
      store,
      redact: (t) => {
        if (t.includes('poison')) throw new SyntaxError('bad value');
        return t;
      },
      health: { raise: (i) => (raised.push(i.key), { item: {} as never, created: true }) },
      log: (msg) => logged.push(msg),
    });
    const batch = [
      entry(1, [{ kind: 'text', text: 'ok' }]),
      entry(2, [{ kind: 'text', text: 'poison' }]),
      entry(3, [{ kind: 'text', text: 'poison again' }]),
      entry(4, [{ kind: 'text', text: 'fine' }]),
    ];
    expect(svc.ingest(node.id, run.id, batch)).toBe(4);
    expect(svc.ingest(node.id, run.id, batch)).toBe(4); // a replay changes nothing
    const stored = store.read(run.id, 0, 10);
    expect(stored.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(stored[1]).toMatchObject({
      line: '',
      events: [{ kind: 'error', message: 'transcript entry dropped: bad value' }],
    });
    expect(stored[3]!.events).toEqual([{ kind: 'text', text: 'fine' }]);
    expect(raised).toEqual([`transcript-entry-dropped:${run.id}`]);
    expect(logged.filter((m) => m === 'transcript entry dropped')).toHaveLength(1);
  });

  it('redacts node join tokens in every shape a provisioning transcript carries them (task VM-181)', () => {
    const { node, run } = fixture();
    const secret = new TokenService({ repos: db.repos }).create({ scope: 'join', name: 'deck' }).secret;
    const redactor = new Redactor();
    const store = new MemoryTranscriptStore();
    const svc = new TranscriptService({ repos: db.repos, store, redact: (t) => redactor.redactString(t) });
    const script = `# vibem node service for deck\nset -eu\nVIBEM_JOIN='${secret}'\ndocker run -e VIBEM_JOIN_TOKEN="$VIBEM_JOIN"`;
    svc.ingest(node.id, run.id, [
      // The script as a tool input, a JSON answer of `vibem provision join-token --json` as tool output (JSON-escaped:
      // `\nVIBEM_JOIN=…`), a URL-encoded value and the raw provider line around it all.
      entry(
        1,
        [
          { kind: 'tool_use', name: 'Bash', input: { command: `vibem provision exec p1 --step s6 ${script}` } },
          { kind: 'tool_result', output: JSON.stringify({ script, token: secret }) },
          { kind: 'text', text: `join=${encodeURIComponent(secret)}&x=1 and plain ${secret}.` },
        ],
        JSON.stringify({ type: 'user', content: JSON.stringify({ script }) }),
      ),
    ]);
    const [stored] = store.read(run.id, 0, 10);
    expect(secret.startsWith('vbm_')).toBe(true);
    expect(JSON.stringify(stored)).not.toContain(secret.slice(4));
    expect(JSON.stringify(stored)).toContain('VIBEM_JOIN=');
  });

  it('tracks the current context and window; a compaction resets it; new sessions start with the known window (VM-78)', () => {
    const { node, project } = fixture();
    const account = db.repos.accounts.create({ provider: 'claude', name: 'claude-a', kind: 'subscription' });
    const mk = () =>
      db.repos.runs.create({
        project_id: project.id,
        mode: 'controller',
        node_id: node.id,
        account_id: account.id,
        provider: 'claude',
        model: 'claude-haiku-5-5',
        effort: 'low',
      });
    const svc = new TranscriptService({ repos: db.repos, store: new MemoryTranscriptStore() });
    const first = mk();
    expect(db.repos.runs.get(first.id)).toMatchObject({ context_tokens: null, context_window: null });
    svc.ingest(node.id, first.id, [
      entry(1, [{ kind: 'session', sessionId: 's' }]),
      entry(2, [{ kind: 'context', tokens: 41_000, model: 'claude-haiku-5-5' }]),
      entry(3, [{ kind: 'context', tokens: 148_500, model: 'claude-haiku-5-5' }]),
      entry(4, [
        { kind: 'context', window: 1_000_000, model: 'claude-haiku-5-5' },
        { kind: 'result', ok: true },
      ]),
    ]);
    // The latest call, not a sum.
    expect(db.repos.runs.get(first.id)).toMatchObject({ context_tokens: 148_500, context_window: 1_000_000 });
    svc.ingest(node.id, first.id, [entry(5, [{ kind: 'compaction', trigger: 'manual', preTokens: 148_500 }])]);
    expect(db.repos.runs.get(first.id)).toMatchObject({ context_tokens: null, context_window: 1_000_000 });
    svc.ingest(node.id, first.id, [entry(6, [{ kind: 'context', tokens: 12_300 }])]);
    expect(db.repos.runs.get(first.id)!.context_tokens).toBe(12_300);
    // The next session of the same account and model knows the window from its first entry on.
    const second = mk();
    svc.ingest(node.id, second.id, [entry(1, [{ kind: 'session', sessionId: 's2' }])]);
    expect(db.repos.runs.get(second.id)).toMatchObject({ context_tokens: null, context_window: 1_000_000 });
  });

  it('pages normalised entries (skipping lines without events) and raw lines by seq', () => {
    const { node, run } = fixture();
    const svc = new TranscriptService({ repos: db.repos, store: new MemoryTranscriptStore() });
    svc.ingest(node.id, run.id, [
      entry(1, [{ kind: 'text', text: 'a' }]),
      entry(2),
      entry(3, [{ kind: 'text', text: 'b' }]),
      entry(4, [{ kind: 'result', ok: true }]),
    ]);
    const first = svc.read(run.id, { limit: 2 });
    expect(first.items.map((i) => i.seq)).toEqual([1, 3]);
    expect(first.next_after_seq).toBe(3);
    const rest = svc.read(run.id, { afterSeq: 3 });
    expect(rest.items.map((i) => i.seq)).toEqual([4]);
    expect(rest.next_after_seq).toBeNull();
    expect(svc.read(run.id, { format: 'raw' }).items).toHaveLength(4);
    expect(() => svc.read('01JZZZZZZZZZZZZZZZZZZZZZZZ')).toThrow(/not found/);
  });
});

describe('FileTranscriptStore', () => {
  it('appends JSONL, finalises to gzip, reads both, reopens on a late append and survives a restart', () => {
    const dir = join(tmp, 'transcripts');
    const id = '01JABCDEFGHJKMNPQRSTVWXYZ0';
    const store = new FileTranscriptStore(dir);
    store.append(id, [entry(1), entry(2)]);
    expect(existsSync(join(dir, `${id}.jsonl`))).toBe(true);
    store.finalize(id);
    expect(existsSync(join(dir, `${id}.jsonl`))).toBe(false);
    expect(existsSync(join(dir, `${id}.jsonl.gz`))).toBe(true);
    const again = new FileTranscriptStore(dir);
    expect(again.lastSeq(id)).toBe(2);
    expect(again.read(id, 1, 10).map((e) => e.seq)).toEqual([2]);
    again.append(id, [entry(3)]);
    expect(again.read(id, 0, 10).map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(() => store.append('../etc/passwd', [entry(1)])).toThrow(/invalid run id/);
  });

  it('a write cut short by a full disk leaves nothing of the batch behind (VM-2430)', () => {
    const dir = join(tmp, 'transcripts');
    const id = '01JABCDEFGHJKMNPQRSTVWXYZ2';
    let full = false;
    // A full disk takes only the first entry and a half.
    const store = new FileTranscriptStore(dir, (file, text, opts) => {
      if (!full) return appendFileSync(file, text, opts);
      appendFileSync(file, text.slice(0, text.indexOf('\n') + 20), opts);
      throw new Error('ENOSPC: no space left on device, write');
    });
    store.append(id, [entry(1)]);
    full = true;
    expect(() => store.append(id, [entry(2), entry(3)])).toThrow('ENOSPC');
    full = false;
    expect(new FileTranscriptStore(dir).lastSeq(id)).toBe(1);
    store.append(id, [entry(4)]);
    expect(store.read(id, 0, 10).map((e) => e.seq)).toEqual([1, 4]);
  });

  it.each([
    ['no crash', 0, 2],
    ['only the line break lost', 1, 2],
    ['half an entry lost', 20, 1],
  ])('keeps the entries sent again after a crash in the middle of an append: %s (VM-2431)', (_name, torn, last) => {
    const dir = join(tmp, 'transcripts');
    const id = '01JABCDEFGHJKMNPQRSTVWXYZ3';
    new FileTranscriptStore(dir).append(id, [entry(1), entry(2)]);
    const file = join(dir, `${id}.jsonl`);
    truncateSync(file, statSync(file).size - torn);
    const store = new FileTranscriptStore(dir); // the restarted master
    expect(store.lastSeq(id)).toBe(last);
    // The node sends what was not stored.
    store.append(
      id,
      [entry(2), entry(3)].filter((e) => e.seq > last),
    );
    expect(store.read(id, 0, 10)).toEqual([entry(1), entry(2), entry(3)]);
  });

  it('a page parses only its own entries, live and compressed (VM-3081)', () => {
    const dir = join(tmp, 'transcripts');
    const id = '01JABCDEFGHJKMNPQRSTVWXYZ4';
    const store = new FileTranscriptStore(dir);
    const all = Array.from({ length: 40 }, (_, i) => entry(i + 1, [{ kind: 'text', text: `é${i}\n🙂` }]));
    store.append(id, all.slice(0, 20));
    store.read(id, 0, 1);
    store.append(id, all.slice(20));
    const parse = vi.spyOn(JSON, 'parse');
    try {
      for (const s of [store, new FileTranscriptStore(dir)]) {
        parse.mockClear();
        expect(s.read(id, 18, 4)).toEqual(all.slice(18, 22));
        expect(s.read(id, 38, 10)).toEqual(all.slice(38));
        expect(s.read(id, 40, 10)).toEqual([]);
        expect(s.lastSeq(id)).toBe(40);
        // The new store looks at the last entry once: a glued line must not count (VM-3105).
        expect(parse).toHaveBeenCalledTimes(s === store ? 6 : 7);
        store.finalize(id);
      }
    } finally {
      parse.mockRestore();
    }
  });

  it('skips half an entry with the replayed one glued to it, as masters before VM-2431 left it (VM-3105)', () => {
    const dir = join(tmp, 'transcripts');
    const id = '01JABCDEFGHJKMNPQRSTVWXYZ7';
    const file = join(dir, `${id}.jsonl`);
    const line = (seq: number) => `${JSON.stringify(entry(seq))}\n`;
    const glued = (seq: number) => line(seq).slice(0, 30) + line(seq);
    const seqs = (s: FileTranscriptStore, after: number, limit: number) => s.read(id, after, limit).map((e) => e.seq);
    new FileTranscriptStore(dir); // creates the directory
    writeFileSync(file, line(1) + glued(2) + line(3) + glued(4) + glued(5) + line(6) + glued(7));

    const live = new FileTranscriptStore(dir);
    expect(live.lastSeq(id)).toBe(6);
    expect(seqs(new FileTranscriptStore(dir), 0, 100)).toEqual([1, 3, 6]);
    // A page is filled past the glued lines: a short one would look like the end.
    expect(seqs(new FileTranscriptStore(dir), 0, 2)).toEqual([1, 3]);
    expect(seqs(new FileTranscriptStore(dir), 1, 2)).toEqual([3, 6]);
    expect(seqs(live, 3, 1)).toEqual([6]);
    expect(seqs(live, 6, 10)).toEqual([]);
    live.append(id, [entry(7)]);
    expect(seqs(live, 1, 100)).toEqual([3, 6, 7]);

    live.finalize(id);
    expect(seqs(live, 0, 100)).toEqual([1, 3, 6, 7]);
    // Redaction of stored transcripts gets through and leaves the glued lines out.
    expect(live.rewrite(id, (e) => (e.seq === 3 ? entry(3, [], 'redacted') : e))).toBe(true);
    expect(live.read(id, 0, 100)).toEqual([entry(1), entry(3, [], 'redacted'), entry(6), entry(7)]);
  });

  it('shows entries that replace a torn last line of the same length (VM-3106)', () => {
    const dir = join(tmp, 'transcripts');
    const id = '01JABCDEFGHJKMNPQRSTVWXYZ8';
    const store = new FileTranscriptStore(dir);
    store.append(id, [entry(1)]);
    const next = [entry(2), entry(3)];
    const length = next.map((e) => `${JSON.stringify(e)}\n`).join('').length;
    appendFileSync(join(dir, `${id}.jsonl`), JSON.stringify(entry(2, [], 'x'.repeat(length))).slice(0, length));
    expect(store.read(id, 0, 10)).toEqual([entry(1)]); // the index covers the torn line
    store.append(id, next);
    expect(store.read(id, 0, 10)).toEqual([entry(1), ...next]);
    store.append(id, [entry(4)]);
    expect(store.read(id, 0, 10)).toEqual([entry(1), ...next, entry(4)]);
  });

  it('compresses in the background; an entry that arrives meanwhile is kept (VM-3081)', async () => {
    const dir = join(tmp, 'transcripts');
    const id = '01JABCDEFGHJKMNPQRSTVWXYZ5';
    const store = new FileTranscriptStore(dir);
    const plain = join(dir, `${id}.jsonl`);
    store.append(id, [entry(1)]);
    const first = store.finalizeLater(id);
    expect(existsSync(plain)).toBe(true); // the caller goes on before it is compressed
    store.append(id, [entry(2)]);
    expect(await first).toBe(false);
    expect(store.read(id, 0, 10)).toEqual([entry(1), entry(2)]);
    expect(await store.finalizeLater(id)).toBe(true);
    expect(readdirSync(dir)).toEqual([`${id}.jsonl.gz`]);
    expect((statSync(`${plain}.gz`).mode & 0o777).toString(8)).toBe('600');
    expect(store.read(id, 0, 10)).toEqual([entry(1), entry(2)]);
    const gone = '01JABCDEFGHJKMNPQRSTVWXYZ6';
    store.append(gone, [entry(1)]);
    const later = store.finalizeLater(gone);
    store.remove(gone);
    expect(await later.catch(() => false)).toBe(false);
    expect(readdirSync(dir)).toEqual([`${id}.jsonl.gz`]);
  });

  it('keeps the directory 0700 and transcript files 0600 regardless of the umask (task 231)', () => {
    const old = process.umask(0o022);
    try {
      const dir = join(tmp, 'transcripts');
      const id = '01JABCDEFGHJKMNPQRSTVWXYZ1';
      const store = new FileTranscriptStore(dir);
      const mode = (p: string) => (statSync(p).mode & 0o777).toString(8);
      expect(mode(dir)).toBe('700');
      store.append(id, [entry(1)]);
      expect(mode(join(dir, `${id}.jsonl`))).toBe('600');
      store.finalize(id);
      expect(mode(join(dir, `${id}.jsonl.gz`))).toBe('600');
      store.append(id, [entry(2)]);
      expect(mode(join(dir, `${id}.jsonl`))).toBe('600');
    } finally {
      process.umask(old);
    }
  });
});

describe('GET /runs/:id/transcript', () => {
  it('is served to the owner, the project controller and runs of the project, not to other projects or nodes', async () => {
    const { node, project, run } = fixture();
    const otherProject = db.repos.projects.create({ slug: 'other', name: 'Other' });
    const tokens = new TokenService({ repos: db.repos });
    const store = new MemoryTranscriptStore();
    const app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db,
      tokens,
      transcripts: store,
    });
    try {
      app.transcripts!.ingest(node.id, run.id, [entry(1, [{ kind: 'text', text: 'hi' }])]);
      const get = (token: string) =>
        app.inject({
          method: 'GET',
          url: `/api/v1/runs/${run.id}/transcript`,
          headers: { authorization: `Bearer ${token}` },
        });
      const owner = await get(tokens.create({ scope: 'owner' }).secret);
      expect(owner.statusCode).toBe(200);
      expect((owner.json() as RunTranscript).items).toEqual([
        { seq: 1, at: expect.any(String), events: [{ kind: 'text', text: 'hi' }] },
      ]);
      expect((await get(tokens.create({ scope: `controller:${project.id}` }).secret)).statusCode).toBe(200);
      expect((await get(tokens.create({ scope: `controller:${otherProject.id}` }).secret)).statusCode).toBe(403);
      // VM-883, VM-1773: the run reads its own transcript, any dev run of the project too; another project's not.
      expect((await get(tokens.create({ scope: `run:${run.id}` }).secret)).statusCode).toBe(200);
      const devRunOf = (projectId: string) =>
        db.repos.runs.create({ project_id: projectId, mode: 'dev', provider: 'claude', model: 'm', effort: 'low' });
      expect((await get(tokens.create({ scope: `run:${devRunOf(project.id).id}` }).secret)).statusCode).toBe(200);
      expect((await get(tokens.create({ scope: `run:${devRunOf(otherProject.id).id}` }).secret)).statusCode).toBe(403);
      const missing = await app.inject({
        method: 'GET',
        url: '/api/v1/runs/01JZZZZZZZZZZZZZZZZZZZZZZZ/transcript',
        headers: { authorization: `Bearer ${tokens.create({ scope: 'owner' }).secret}` },
      });
      expect(missing.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

describe('TranscriptService.activity: background tasks and wake-ups (task VM-240)', () => {
  it('Monitors (VM-387): events update the task started under its tool-use id; the end and the expiry close it', async () => {
    const { ClaudeCodeAdapter } = await import('@vibem/agent-adapters');
    const { readFileSync } = await import('node:fs');
    const lines = readFileSync(
      join(import.meta.dirname, '..', '..', '..', 'agent-adapters', 'test', 'fixtures', 'claude', 'monitor.jsonl'),
      'utf8',
    )
      .split('\n')
      .filter(Boolean);
    const adapter = new ClaudeCodeAdapter();
    const { node, run } = fixture();
    const svc = new TranscriptService({ repos: db.repos, store: new MemoryTranscriptStore() });
    const t0 = Date.parse('2026-12-04T07:27:00.000Z');
    const entries: TranscriptEntry[] = lines.map((line, i) => ({
      seq: i + 1,
      at: new Date(t0 + i * 1000).toISOString(),
      line,
      events: adapter.parse(line) as TranscriptEntry['events'],
    }));
    // Started and the first events: two tasks, both running (an event is not a completion).
    svc.ingest(node.id, run.id, entries.slice(0, 6));
    const mid = svc.activity(run.id).background;
    expect(mid.map((b) => [b.id, b.task_id, b.tool, b.status])).toEqual([
      ['toolu_01Mexit', 'bvyu944oz', 'Monitor', 'running'],
      ['toolu_02Mexp', 'bauu7oujl', 'Monitor', 'running'],
    ]);
    svc.ingest(node.id, run.id, entries.slice(6));
    const end = svc.activity(run.id).background;
    expect(end.map((b) => [b.id, b.status]).sort()).toEqual([
      ['toolu_01Mexit', 'completed'],
      ['toolu_02Mexp', 'completed'],
    ]);
    expect(end.find((b) => b.id === 'toolu_02Mexp')!.summary).toMatch(/^\[Monitor expired after 4s/);
  });

  it('from the Claude fixture: running task + wake-up → waiting; the notification and the next turn clear it', async () => {
    const { ClaudeCodeAdapter } = await import('@vibem/agent-adapters');
    const { readFileSync } = await import('node:fs');
    const lines = readFileSync(
      join(import.meta.dirname, '..', '..', '..', 'agent-adapters', 'test', 'fixtures', 'claude', 'background.jsonl'),
      'utf8',
    )
      .split('\n')
      .filter(Boolean);
    const adapter = new ClaudeCodeAdapter();
    const { node, run } = fixture();
    const store = new MemoryTranscriptStore();
    const svc = new TranscriptService({ repos: db.repos, store });
    const t0 = Date.parse('2026-12-01T10:00:00.000Z');
    const entries: TranscriptEntry[] = lines.map((line, i) => ({
      seq: i + 1,
      at: new Date(t0 + i * 60_000).toISOString(),
      line,
      events: adapter.parse(line) as TranscriptEntry['events'],
    }));
    // Up to the first turn's result (line 7): the gate runs in the background, the wake-up is set, the session waits.
    svc.ingest(node.id, run.id, entries.slice(0, 7));
    const waiting = svc.activity(run.id);
    expect(waiting.waiting).toBe(true);
    expect(waiting.wake).toEqual({
      at: new Date(t0 + 3 * 60_000 + 1500_000).toISOString(),
      reason: 'waiting for the full gate',
    });
    expect(waiting.background).toEqual([
      {
        id: 'toolu_01Gate',
        task_id: 'bzr7ncchj',
        tool: 'Bash',
        description: 'Run the full quality gate',
        command: 'scripts/gate.sh > /tmp/gate.log 2>&1',
        status: 'running',
        started_at: new Date(t0 + 60_000).toISOString(),
        ended_at: null,
        exit_code: null,
        output_path: expect.stringMatching(/bzr7ncchj\.output$/),
        summary: null,
      },
    ]);
    // The notification arrives (still between turns: the wake-up stands, nothing open is left).
    svc.ingest(node.id, run.id, entries.slice(7, 8));
    const notified = svc.activity(run.id);
    expect(notified.background[0]).toMatchObject({
      status: 'failed',
      exit_code: 1,
      ended_at: new Date(t0 + 7 * 60_000).toISOString(),
    });
    expect(notified.waiting).toBe(true);
    // The next turn starts: the wake-up is spent, the session no longer waits; the finished task stays listed.
    svc.ingest(node.id, run.id, entries.slice(8));
    const next = svc.activity(run.id);
    expect(next.wake).toBeNull();
    expect(next.waiting).toBe(false);
    expect(next.background.map((b) => b.status)).toEqual(['failed']);
    // A fresh service (master restart) rebuilds the same from the store.
    const again = new TranscriptService({ repos: db.repos, store }).activity(run.id);
    expect(again).toEqual(next);
  });

  it('keeps the activity of the most recently asked-for runs only; a dropped one is rebuilt from the store (VM-688)', () => {
    const { node, run } = fixture();
    const store = new MemoryTranscriptStore();
    const svc = new TranscriptService({ repos: db.repos, store });
    svc.ingest(node.id, run.id, [entry(1, [{ kind: 'tool', name: 'Bash', input: { command: 'ls' } }])]);
    const first = svc.activity(run.id);
    for (let i = 0; i < ACTIVITIES_KEPT + 5; i++) svc.activity(`01K${String(i).padStart(23, '0')}`);
    expect(svc.trackedActivities).toBe(ACTIVITIES_KEPT);
    expect(svc.activity(run.id)).toEqual(first);
  });

  it('leftover events (VM-966): waiting with the kill time, then killed; jobs the node finished are not open', () => {
    const { node, run } = fixture();
    const svc = new TranscriptService({ repos: db.repos, store: new MemoryTranscriptStore() });
    const until = '2026-11-25T10:05:00.000Z';
    svc.ingest(node.id, run.id, [
      entry(1, [{ kind: 'background_task', id: 'bg1', status: 'running', taskId: 'g1', command: 'scripts/gate.sh' }]),
      entry(2, [{ kind: 'result', ok: true }]),
    ]);
    expect(svc.activity(run.id).leftover).toBeNull();
    svc.ingest(node.id, run.id, [
      entry(3, [{ kind: 'background_task', id: 'bg1', status: 'completed', summary: 'no process left: …' }]),
      entry(4, [{ kind: 'leftover', state: 'waiting', until, commands: ['sleep 999'] }]),
    ]);
    const waiting = svc.activity(run.id);
    expect(waiting.leftover).toEqual({ until, commands: ['sleep 999'], killed_at: null });
    expect(waiting.background.map((b) => b.status)).toEqual(['completed']);
    svc.ingest(node.id, run.id, [
      entry(5, [{ kind: 'leftover', state: 'killed', until: '2026-11-25T10:05:01.000Z', commands: ['sleep 999'] }]),
    ]);
    expect(svc.activity(run.id).leftover).toEqual({
      until,
      commands: ['sleep 999'],
      killed_at: '2026-11-25T10:05:01.000Z',
    });
  });

  it("GET /runs/:id/activity: owner and runs of the project; another project's run token is refused", async () => {
    const app = await buildApp({ env: loadEnv({ VIBEM_DATA_DIR: tmp }), logger: pino({ level: 'silent' }), db });
    try {
      const { node, run } = fixture();
      const owner = new TokenService({ repos: db.repos }).create({ scope: 'owner' }).secret;
      const own = new TokenService({ repos: db.repos }).create({ scope: `run:${run.id}` }).secret;
      // VM-1773: a run of the same project reads it; one of another project does not.
      const elsewhere = db.repos.projects.create({ slug: 'elsewhere', name: 'Elsewhere' });
      const sibling = db.repos.runs.create({
        project_id: run.project_id,
        mode: 'dev',
        node_id: node.id,
        provider: 'claude',
        model: 'm',
        effort: 'low',
      });
      const other = db.repos.runs.create({
        project_id: elsewhere.id,
        mode: 'dev',
        node_id: node.id,
        provider: 'claude',
        model: 'm',
        effort: 'low',
      });
      const foreign = new TokenService({ repos: db.repos }).create({ scope: `run:${other.id}` }).secret;
      const get = (token: string) =>
        app.inject({
          method: 'GET',
          url: `/api/v1/runs/${run.id}/activity`,
          headers: { authorization: `Bearer ${token}` },
        });
      const res = await get(owner);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ run_id: run.id, background: [], wake: null, waiting: false });
      expect((await get(own)).statusCode).toBe(200);
      const tok = new TokenService({ repos: db.repos }).create({ scope: `run:${sibling.id}` }).secret;
      expect((await get(tok)).statusCode).toBe(200);
      expect((await get(foreign)).statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });
});
