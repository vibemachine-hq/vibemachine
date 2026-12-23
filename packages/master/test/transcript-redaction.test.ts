// Vault values in stored transcripts, whatever characters they have (VM-2280): new entries as the API returns them, and
// the one-time pass over transcripts stored earlier.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { SecretVault } from '../src/secrets/vault.js';
import {
  FileTranscriptStore,
  STORED_REDACTION_ID,
  storedRedaction,
  TranscriptRetention,
  TranscriptService,
} from '../src/transcripts/index.js';
import { memoryDb } from './db.js';

const PASSWORD = 'pa"ss\\word-4711'; // secret-scan: allow (fake)
const LOGIN_FILE = JSON.stringify({ auths: { 'registry.example.com': { auth: 'ZmFrZTpmYWtl' } } }, null, 2); // secret-scan: allow (fake)

/** The parts of the recorded lines the tests touch. */
interface Json {
  item: { aggregated_output: string };
  message: { content: { content: string }[] };
  tool_use_result?: unknown;
}
const recorded = (path: string, mark: string): Json =>
  JSON.parse(
    readFileSync(join(import.meta.dirname, '../../agent-adapters/test/fixtures', path), 'utf8')
      .split('\n')
      .find((l) => l.includes(mark))!,
  ) as Json;

/** The recorded line of a tool's output with `output` in place of the recorded one, as the CLI prints it. */
const lines = {
  claude: (output: string) => {
    const ev = recorded('claude/tool-call.jsonl', '"tool_result"');
    ev.message.content[0]!.content = output;
    delete ev.tool_use_result;
    return JSON.stringify(ev);
  },
  codex: (output: string) => {
    const ev = recorded('codex/recorded-tool-call.jsonl', '"item.completed"');
    ev.item.aggregated_output = output;
    return JSON.stringify(ev);
  },
};
const outputOf = (line: string): string => {
  const ev = JSON.parse(line) as Partial<Json>;
  return ev.item?.aggregated_output ?? ev.message!.content[0]!.content;
};

let db: MasterDatabase;
let tmp: string;
let vault: SecretVault;
beforeEach(() => {
  db = memoryDb();
  tmp = mkdtempSync(join(tmpdir(), 'vibem-transcript-redaction-'));
  vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
});
afterEach(() => {
  db.close();
  rmSync(tmp, { recursive: true, force: true });
});

function fixture() {
  const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64', vibem_version: '0.0.0' } as never);
  const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
  const other = db.repos.projects.create({ slug: 'other', name: 'Other' });
  const run = (project_id = project.id, status = 'running') =>
    db.repos.runs.create({
      project_id,
      mode: 'dev',
      node_id: node.id,
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status,
    } as never);
  return { node, project, other, run };
}

describe('the raw transcript from the API', () => {
  let app: FastifyInstance;
  let tokens: TokenService;
  beforeEach(async () => {
    tokens = new TokenService({ repos: db.repos });
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db,
      vault,
      tokens,
    });
  });
  afterEach(() => app.close());

  it('holds no vault value in Claude or Codex tool output, for runs of the project and global controllers', async () => {
    const { node, project, other, run } = fixture();
    vault.put({ name: 'PLAIN', value: 'plain-value-4711', project_ids: [project.id] }); // secret-scan: allow (fake)
    vault.put({ name: 'PASSWORD', value: PASSWORD, project_ids: [project.id] });
    vault.put({ name: 'LOGIN', value: LOGIN_FILE, project_ids: [project.id] });
    const dev = run();
    const outputs = ['plain-value-4711', PASSWORD, LOGIN_FILE].map((v) => `DEPLOY=<${v}>`);
    // Output that is JSON itself holds the value escaped once more.
    outputs.push(JSON.stringify({ deploy: `<${PASSWORD}>` }));
    const entries = (['claude', 'codex'] as const)
      .flatMap((p) => outputs.map((o) => lines[p](o)))
      .map((line, i) => ({ seq: i + 1, at: '2026-12-22T10:00:00.000Z', line, events: [] }));
    (app as unknown as { transcripts: TranscriptService }).transcripts.ingest(node.id, dev.id, entries);
    const read = (scope: string) =>
      app.inject({
        method: 'GET',
        url: `/api/v1/runs/${dev.id}/transcript?format=raw`,
        headers: { authorization: `Bearer ${tokens.create({ scope } as never).secret}` },
      });
    const expected = [...Array<string>(3).fill('DEPLOY=<[REDACTED]>'), '{"deploy":"<[REDACTED]>"}'];
    for (const scope of [`run:${run().id}`, 'controller:global']) {
      const res = await read(scope);
      expect(res.statusCode).toBe(200);
      const items = res.json<{ items: { line: string }[] }>().items;
      expect(items.map((i) => outputOf(i.line))).toEqual([...expected, ...expected]);
    }
    expect((await read(`run:${run(other.id).id}`)).statusCode).toBe(403);
  });
});

describe('transcripts stored earlier', () => {
  function stored() {
    const f = fixture();
    vault.put({ name: 'PASSWORD', value: PASSWORD, project_ids: [f.project.id] });
    const store = new FileTranscriptStore(join(tmp, 'transcripts'));
    const service = new TranscriptService({
      repos: db.repos,
      store,
      redact: (t) => vault.redactor.redactString(t),
    });
    const add = (status: string, line: string, text: string) => {
      const r = f.run(f.project.id, status);
      store.append(r.id, [
        { seq: 1, at: '2026-12-01T10:00:00.000Z', line: 'first', events: [] },
        { seq: 2, at: '2026-12-01T10:00:01.000Z', line, events: [{ kind: 'text', text }] },
      ] as never);
      if (status === 'succeeded') store.finalize(r.id);
      service.indexRun(r.id);
      return db.repos.runs.update(r.id, { transcript_ref: store.ref(r.id) })!;
    };
    const logs: string[] = [];
    const retention = (redact = (id: string) => service.redactStored(id)) =>
      new TranscriptRetention({
        repos: db.repos,
        store,
        redaction: storedRedaction(db.sqlite, redact),
        log: (m) => logs.push(m),
      });
    return { store, service, add, retention, logs };
  }

  it('are redacted once by the gc: compressed and live ones, with the search index', async () => {
    const { store, add, retention } = stored();
    const leak = lines.claude(`DEPLOY=<${PASSWORD}>`);
    const quoted = JSON.stringify({ deploy: PASSWORD, note: 'findme' });
    const done = add('succeeded', leak, quoted);
    const idle = add('idle', leak, 'nothing here');
    const clean = add('succeeded', 'clean', 'nothing here');
    const indexed = () =>
      db.sqlite.prepare('SELECT text FROM transcripts_fts WHERE run_id = ?').pluck().all(done.id).join('\n');
    expect(indexed()).toContain('ss\\\\word-4711');

    expect(await retention().gc(null)).toMatchObject({ redacted: 2 });
    for (const r of [done, idle]) {
      const entries = store.read(r.id, 0, 10);
      expect(entries.map((e) => e.seq)).toEqual([1, 2]);
      expect(outputOf(entries[1]!.line)).toBe('DEPLOY=<[REDACTED]>');
    }
    expect(store.read(done.id, 1, 1)[0]!.events).toEqual([
      { kind: 'text', text: '{"deploy":"[REDACTED]","note":"findme"}' },
    ]);
    expect(indexed()).toContain('findme');
    expect(indexed()).not.toContain('word-4711');
    expect(store.read(clean.id, 0, 10)[1]!.line).toBe('clean');
    // Same files as before: a finished one compressed, a live one plain and still appendable.
    const file = (id: string, ext: string) => readFileSync(join(tmp, 'transcripts', `${id}.${ext}`));
    expect(gunzipSync(file(done.id, 'jsonl.gz')).toString()).not.toContain('word-4711');
    expect(file(idle.id, 'jsonl').toString()).not.toContain('word-4711');
    store.append(idle.id, [{ seq: 3, at: '2026-12-01T10:00:02.000Z', line: 'later', events: [] }]);
    expect(store.read(idle.id, 0, 10)).toHaveLength(3);

    // Once only.
    expect((await retention().gc(null)).redacted).toBeUndefined();
  });

  it('get the pass again when one of them failed', async () => {
    const { service, add, retention, logs } = stored();
    const bad = add('succeeded', lines.claude(PASSWORD), 'a');
    add('succeeded', lines.claude(PASSWORD), 'b');
    const failing = retention((id) => {
      if (id === bad.id) throw new Error('disk full');
      return service.redactStored(id);
    });
    expect(await failing.gc(null)).toMatchObject({ redacted: 1 });
    expect(logs).toEqual([`stored transcript of run ${bad.id} not redacted: disk full`]);
    const recordedPass = () => db.sqlite.prepare('SELECT 1 FROM data_migrations WHERE id = ?').get(STORED_REDACTION_ID);
    expect(recordedPass()).toBeUndefined();
    expect(await retention().gc(null)).toMatchObject({ redacted: 1 });
    expect(recordedPass()).toBeDefined();
  });
});
