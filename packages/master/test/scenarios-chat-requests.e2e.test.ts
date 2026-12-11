// Chat requests (task VM-994) on the real platform — master, in-process node, mock Claude CLI as local processes: a
// controller session sends a request into its chat with its own token, the owner answers, and the session gets the
// structured answer as its next message; answered while the session sleeps, the answer wakes it. The secret widget
// (VM-995): the owner's value goes to the vault only — the session, transcript, database, logs and files never see it.
import { randomBytes } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { ChatRequest, Run } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, type World } from './scenarios/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

const CLAUDE = { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low', max_run_minutes: 2 };

async function status(w: World, id: string, wanted: string[]): Promise<Run> {
  const end = Date.now() + 30_000;
  let run = w.db.repos.runs.get(id) as Run | undefined;
  while (run && !wanted.includes(run.status)) {
    run = await w.waitForRunStateChange(id, run.status, end - Date.now());
  }
  if (!run) throw new Error(`run ${id} is missing`);
  return run;
}

async function eventually(probe: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!(await probe())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function texts(w: World, id: string): Promise<string[]> {
  const t = await w.api<{ items: { events?: { kind: string; text?: string }[] }[] }>('GET', `/runs/${id}/transcript`);
  return t.body.items.flatMap((i) => i.events ?? []).flatMap((e) => (e.text ? [`${e.kind}: ${e.text}`] : []));
}

describe('chat requests reach the session (VM-994)', () => {
  it(
    "a controller's request is answered by the owner; the answer arrives as a message, also waking a sleeping session",
    { timeout: 120_000 },
    async () => {
      world = await createWorld({
        providers: ['claude'],
        config: {
          modes: { dev: CLAUDE },
          controller: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' },
        },
      });
      const w = world;
      let token = '';
      w.onSessionStart = (spec) => {
        if (spec.labels?.['vibem.mode'] === 'controller') token = w.runToken(spec);
      };
      w.byMode.controller = JSON.stringify({
        turns: [{ steps: ['Hello.'] }, { steps: ['Got: {{prompt}}'] }, { steps: ['Again: {{prompt}}'] }],
      });
      const id = (await w.api<Run>('POST', '/projects/demo/controller', { text: 'Hi.' })).body.id;
      await eventually(async () => (await texts(w, id)).some((t) => t.includes('Hello.')), 30_000, 'turn 1');
      expect(token).not.toBe('');

      // The session asks with its own (controller) token.
      const ask = { kind: 'text', spec: { title: 'Which region?', options: ['eu-west', 'us-east'] } };
      const made = await w.api<ChatRequest>('POST', `/runs/${id}/chat-requests`, ask, token);
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const listed = await w.api<{ items: ChatRequest[] }>('GET', `/runs/${id}/chat-requests?state=pending`);
      expect(listed.body.items.map((r) => r.id)).toEqual([made.body.id]);
      const answered = await w.api<ChatRequest>('POST', `/chat-requests/${made.body.id}/answer`, {
        answer: { text: 'eu-west' },
      });
      expect(answered.status, JSON.stringify(answered.body)).toBe(200);
      expect(answered.body).toMatchObject({ state: 'answered', delivered_to: id, summary: 'eu-west' });
      await eventually(
        async () =>
          (await texts(w, id)).some((t) => t.includes(`Got: [chat request ${made.body.id} answered] Which region?`)),
        30_000,
        'the answer as the next turn',
      );
      // The session reads the state with its token (what `vibem chat request --wait` polls).
      const seen = await w.api<ChatRequest>('GET', `/chat-requests/${made.body.id}`, undefined, token);
      expect(seen.body.answer).toEqual({ text: 'eu-west' });

      // Asleep: the answer wakes it on its node.
      const second = await w.api<ChatRequest>('POST', `/runs/${id}/chat-requests`, ask, token);
      expect(second.status).toBe(201);
      expect((await w.api<Run>('POST', `/runs/${id}/control`, { action: 'sleep' })).status).toBe(200);
      await status(w, id, ['idle']);
      const late = await w.api<ChatRequest>('POST', `/chat-requests/${second.body.id}/answer`, {
        answer: { text: 'us-east' },
      });
      expect(late.status, JSON.stringify(late.body)).toBe(200);
      await eventually(
        async () => (await texts(w, id)).some((t) => t.includes(`Again: [chat request ${second.body.id} answered]`)),
        30_000,
        'the resumed turn with the answer',
      );
      // Both inputs say which request they answer (VM-1150), delivered live and when waking the session.
      const inputs = await w.api<{ items: { type: string; data: Record<string, unknown> }[] }>(
        'GET',
        `/activity?run=${id}&type=run.input&limit=50`,
      );
      const linked = inputs.body.items
        .filter((e) => e.type === 'run.input' && e.data.chat_request_id)
        .map((e) => [e.data.chat_request_id, e.data.chat_request_kind]);
      expect(linked.sort()).toEqual(
        [
          [made.body.id, 'text'],
          [second.body.id, 'text'],
        ].sort(),
      );
      await w.api<Run>('POST', `/runs/${id}/stop`, {});
      await w.waitEnded(id);
    },
  );
});

/** Every file under `dir` whose content contains `needle` (paths relative to `dir`). */
async function filesContaining(dir: string, needle: string): Promise<string[]> {
  const hits: string[] = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const content = await readFile(path).catch(() => null);
    if (content?.includes(needle)) hits.push(relative(dir, path));
  }
  return hits;
}

/** `table.column` of every text cell of the master database that contains `needle`. */
function dbCellsContaining(w: World, needle: string): string[] {
  const out: string[] = [];
  const tables = w.db.sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];
  for (const { name } of tables) {
    for (const col of w.db.sqlite.pragma(`table_info("${name}")`) as { name: string }[]) {
      const rows = w.db.sqlite
        .prepare(`SELECT 1 FROM "${name}" WHERE typeof("${col.name}") = 'text' AND instr("${col.name}", ?) > 0`)
        .all(needle);
      if (rows.length) out.push(`${name}.${col.name}`);
    }
  }
  return out;
}

describe('the secret widget (VM-995)', () => {
  it(
    'the owner creates, generates and picks secrets in the chat; the session gets only names, the value is nowhere',
    { timeout: 120_000 },
    async () => {
      const logLines: string[] = [];
      world = await createWorld({
        providers: ['claude'],
        fileTranscripts: true,
        logLines,
        config: {
          modes: { dev: CLAUDE },
          controller: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' },
        },
      });
      const w = world;
      let token = '';
      w.onSessionStart = (spec) => {
        if (spec.labels?.['vibem.mode'] === 'controller') token = w.runToken(spec);
      };
      w.byMode.controller = JSON.stringify({
        turns: [
          { steps: ['Hello.'] },
          { steps: ['One: {{prompt}}'] },
          { steps: ['Two: {{prompt}}'] },
          { steps: ['Three: {{prompt}}'] },
        ],
      });
      const id = (await w.api<Run>('POST', '/projects/demo/controller', { text: 'Deploy to web-1.' })).body.id;
      await eventually(async () => (await texts(w, id)).some((t) => t.includes('Hello.')), 30_000, 'turn 1');
      const value = `vm995-${randomBytes(16).toString('hex')}`;

      // 1. Pasted: stored in the vault for the project; the session gets the name, scope and type.
      const ask = {
        kind: 'secret',
        spec: { name: 'WEB1_TOKEN', type: 'token', description: 'API token of **web-1** for the deploy' },
      };
      const made = await w.api<ChatRequest>('POST', `/runs/${id}/chat-requests`, ask, token);
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      expect(made.body.spec).toMatchObject({ scope: 'project', project: 'demo' });
      const answered = await w.api<ChatRequest>('POST', `/chat-requests/${made.body.id}/answer`, {
        answer: { source: 'value', name: 'WEB1_TOKEN', secret: { value } },
      });
      expect(answered.status, JSON.stringify(answered.body)).toBe(200);
      expect(answered.body.answer).toEqual({ name: 'WEB1_TOKEN', scope: 'project', type: 'token', project: 'demo' });
      expect(answered.body.summary).toBe('WEB1_TOKEN (project demo, Token)');
      const stored = w.db.repos.secrets.get('WEB1_TOKEN');
      expect(stored?.project_ids).toEqual([w.project.id]);
      await eventually(
        async () => (await texts(w, id)).some((t) => t.includes(`One: [chat request ${made.body.id} answered]`)),
        30_000,
        'the name as the next turn',
      );

      // 2. Generated SSH key pair: the session (and the window) get the public key, the private key stays in the vault.
      const ssh = {
        kind: 'secret',
        spec: { name: 'WEB1_SSH_KEY', type: 'ssh_private_key', public_key_hint: 'authorized_keys of deploy@web-1' },
      };
      const second = await w.api<ChatRequest>('POST', `/runs/${id}/chat-requests`, ssh, token);
      const generated = await w.api<ChatRequest>('POST', `/chat-requests/${second.body.id}/answer`, {
        answer: { source: 'generate', name: 'WEB1_SSH_KEY' },
      });
      expect(generated.status, JSON.stringify(generated.body)).toBe(200);
      const publicKey = (generated.body.answer as { public_key?: string }).public_key ?? '';
      expect(publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/=]+ vibemachine-web1_ssh_key$/);
      await eventually(
        async () => (await texts(w, id)).some((t) => t.includes('Two: ') && t.includes(publicKey)),
        30_000,
        'the public key as the next turn',
      );

      // 3. An existing secret picked instead: nothing is written.
      const third = await w.api<ChatRequest>('POST', `/runs/${id}/chat-requests`, ask, token);
      const taken = await w.api<{ error: { details: { reason: string } } }>(
        'POST',
        `/chat-requests/${third.body.id}/answer`,
        { answer: { source: 'value', name: 'WEB1_TOKEN', secret: { value: 'other' } } },
      );
      expect(taken.status).toBe(409);
      expect(taken.body.error.details.reason).toBe('secret_exists');
      const picked = await w.api<ChatRequest>('POST', `/chat-requests/${third.body.id}/answer`, {
        answer: { source: 'existing', name: 'WEB1_TOKEN' },
      });
      expect(picked.body.answer).toEqual({ name: 'WEB1_TOKEN', scope: 'project', type: 'token', project: 'demo' });
      expect(w.db.repos.secrets.get('WEB1_TOKEN')?.version).toBe(stored?.version);
      await eventually(async () => (await texts(w, id)).some((t) => t.includes('Three: ')), 30_000, 'turn 4');
      await w.api<Run>('POST', `/runs/${id}/stop`, {});
      await w.waitEnded(id);

      // The value and the private key are nowhere: transcript, database (requests, events, inbox, notifications…),
      // master and node logs, and every file of the world (transcripts on disk, node data dir, session state).
      const all = (await texts(w, id)).join('\n');
      expect(all).toContain('WEB1_TOKEN'); // the scan reads what the session saw
      expect(logLines.length).toBeGreaterThan(0);
      for (const needle of [value, 'PRIVATE KEY']) {
        expect(all).not.toContain(needle);
        expect(dbCellsContaining(w, needle), needle).toEqual([]);
        expect(logLines.filter((l) => l.includes(needle))).toEqual([]);
        expect(w.nodeLog.filter((l) => l.includes(needle))).toEqual([]);
        expect(await filesContaining(w.dir, needle), needle).toEqual([]);
      }
      expect(await filesContaining(w.dir, 'WEB1_TOKEN')).not.toEqual([]); // the transcript files were scanned
    },
  );
});

describe('questions and forms (VM-996)', () => {
  it(
    'several questions answered at once and a form with pickers and a file reach the session as structured answers',
    { timeout: 120_000 },
    async () => {
      world = await createWorld({
        providers: ['claude'],
        config: {
          modes: { dev: CLAUDE },
          controller: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' },
        },
      });
      const w = world;
      let token = '';
      w.onSessionStart = (spec) => {
        if (spec.labels?.['vibem.mode'] === 'controller') token = w.runToken(spec);
      };
      w.byMode.controller = JSON.stringify({
        turns: [{ steps: ['Hello.'] }, { steps: ['Q: {{prompt}}'] }, { steps: ['F: {{prompt}}'] }],
      });
      const id = (await w.api<Run>('POST', '/projects/demo/controller', { text: 'Plan the deploy.' })).body.id;
      await eventually(async () => (await texts(w, id)).some((t) => t.includes('Hello.')), 30_000, 'turn 1');

      // Questions: three in one window; one option, one Other answer, one left unanswered.
      const questions = {
        kind: 'questions',
        spec: {
          title: 'Deploy setup',
          questions: [
            {
              id: 'strategy',
              question: 'How to roll out?',
              options: ['blue-green', 'rolling'],
              recommended: 'rolling',
            },
            { id: 'db', question: 'Which database?', options: ['postgres', 'sqlite'], required: true },
            { id: 'notes', question: 'Anything else?' },
          ],
        },
      };
      const asked = await w.api<ChatRequest>('POST', `/runs/${id}/chat-requests`, questions, token);
      expect(asked.status, JSON.stringify(asked.body)).toBe(201);
      const missing = await w.api<{ error: { details: { reason: string } } }>(
        'POST',
        `/chat-requests/${asked.body.id}/answer`,
        { answer: { answers: { strategy: { selected: ['rolling'] } } } },
      );
      expect(missing.status).toBe(400);
      expect(missing.body.error.details.reason).toBe('invalid_answer');
      const answers = {
        strategy: { selected: ['blue-green'] },
        db: { selected: [], other: 'keep MariaDB' },
        notes: { selected: [] },
      };
      const answered = await w.api<ChatRequest>('POST', `/chat-requests/${asked.body.id}/answer`, {
        answer: { answers },
      });
      expect(answered.status, JSON.stringify(answered.body)).toBe(200);
      expect(answered.body.answer).toEqual({
        answers: { strategy: { selected: ['blue-green'] }, db: { selected: [], other: 'keep MariaDB' } },
      });
      expect(answered.body.summary).toBe('strategy: blue-green · db: Other: keep MariaDB · 1 unanswered');
      await eventually(
        async () =>
          (await texts(w, id)).some(
            (t) => t.includes(`Q: [chat request ${asked.body.id} answered] Deploy setup`) && t.includes('keep MariaDB'),
          ),
        30_000,
        'the answers as the next turn',
      );

      // Form: pickers resolve to names, the file arrives as an attachment of the answer message.
      const node = w.db.repos.nodes.list()[0]!;
      const form = {
        kind: 'form',
        spec: {
          title: 'Deploy target',
          fields: [
            { id: 'host', label: 'Host', type: 'text', required: true },
            { id: 'port', label: 'Port', type: 'number', integer: true, min: 1, max: 65535, default: 22 },
            { id: 'env', label: 'Environment', type: 'select', options: ['staging', 'production'] },
            { id: 'dry', label: 'Dry run first', type: 'toggle' },
            { id: 'node', label: 'Build on', type: 'node' },
            { id: 'repo', label: 'Repo', type: 'repo' },
            { id: 'project', label: 'Project', type: 'project' },
            { id: 'config', label: 'Server config', type: 'file', required: true },
          ],
        },
      };
      const made = await w.api<ChatRequest>('POST', `/runs/${id}/chat-requests`, form, token);
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      expect((made.body.spec as { fields: { id: string; project?: string }[] }).fields[5]).toMatchObject({
        project: 'demo',
      });
      const content = `listen 8080 # vm996-${randomBytes(6).toString('hex')}\n`;
      const file = { name: 'nginx.conf', mime: 'text/plain', data: Buffer.from(content).toString('base64') };
      const unknown = await w.api<{ error: { message: string } }>('POST', `/chat-requests/${made.body.id}/answer`, {
        answer: { values: { host: 'web-1', node: 'no-such-node' }, files: { config: file } },
      });
      expect(unknown.status).toBe(400);
      expect(unknown.body.error.message).toContain('node: node no-such-node not found');
      const submitted = await w.api<ChatRequest>('POST', `/chat-requests/${made.body.id}/answer`, {
        answer: {
          values: {
            host: ' web-1 ',
            port: '2222',
            env: 'staging',
            dry: true,
            node: node.id,
            repo: 'workspace',
            project: 'demo',
          },
          files: { config: file },
        },
      });
      expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
      expect(submitted.body.answer).toEqual({
        values: {
          host: 'web-1',
          port: 2222,
          env: 'staging',
          dry: true,
          node: node.name,
          repo: 'workspace',
          project: 'demo',
          config: { name: 'nginx.conf', mime: 'text/plain', size: content.length, attachment: 'config-nginx.conf' },
        },
      });
      // The stored request keeps no file content.
      expect(dbCellsContaining(w, Buffer.from(content).toString('base64'))).toEqual([]);
      await eventually(
        async () =>
          (await texts(w, id)).some(
            (t) =>
              t.includes(`F: [chat request ${made.body.id} answered] Deploy target`) &&
              /attachments\/\d{4}-\d{2}-\d{2}\/\d{6}-config-nginx\.conf/.test(t),
          ),
        30_000,
        'the form answer with its attachment as the next turn',
      );
      // The file is in the session workspace (the normal attachment path; this world has no artifact store).
      const saved = await filesContaining(w.dir, content.trim());
      expect(
        saved.some((p) => /attachments\/\d{4}-\d{2}-\d{2}\/\d{6}-config-nginx\.conf$/.test(p)),
        saved.join(', '),
      ).toBe(true);
      await w.api<Run>('POST', `/runs/${id}/stop`, {});
      await w.waitEnded(id);
    },
  );
});

describe('apply as owner (VM-998)', () => {
  it(
    'a controller proposes an owner-only call; the owner applies it with their rights and the result returns; a reject sends the reason',
    { timeout: 120_000 },
    async () => {
      world = await createWorld({
        providers: ['claude'],
        config: {
          modes: { dev: CLAUDE },
          controller: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' },
        },
      });
      const w = world;
      let token = '';
      w.onSessionStart = (spec) => {
        if (spec.labels?.['vibem.mode'] === 'controller') token = w.runToken(spec);
      };
      w.byMode.controller = JSON.stringify({
        turns: [{ steps: ['Hello.'] }, { steps: ['A: {{prompt}}'] }, { steps: ['R: {{prompt}}'] }],
      });
      const id = (await w.api<Run>('POST', '/projects/demo/controller', { text: 'Raise the push limit.' })).body.id;
      await eventually(async () => (await texts(w, id)).some((t) => t.includes('Hello.')), 30_000, 'turn 1');

      // The controller cannot make the call itself.
      const change = { git: { push_max_mb: 321 } };
      const direct = await w.api('PATCH', '/projects/demo/config', change, token);
      expect(direct.status, JSON.stringify(direct.body)).toBe(403);

      // Proposals of refused or unknown calls are turned away.
      const refused = await w.api<{ error: { message: string } }>(
        'POST',
        `/runs/${id}/chat-requests`,
        { kind: 'owner_action', spec: { title: 'Token', method: 'POST', path: '/tokens', body: {}, what: 'x' } },
        token,
      );
      expect(refused.status).toBe(400);
      expect(refused.body.error.message).toContain('createToken cannot be applied from a chat');
      const unknown = await w.api(
        'POST',
        `/runs/${id}/chat-requests`,
        { kind: 'owner_action', spec: { title: 'X', method: 'POST', path: '/nope', what: 'x' } },
        token,
      );
      expect(unknown.status).toBe(400);

      const proposal = {
        kind: 'owner_action',
        spec: {
          title: 'Raise the push limit to 321 MB',
          method: 'PATCH',
          path: '/api/v1/projects/demo/config',
          body: change,
          what: 'Sets `git.push_max_mb` of **demo** to 321.',
          why: 'Release bundles are larger than the default.',
          risk: 'low',
          diff: '- git.push_max_mb: (default)\n+ git.push_max_mb: 321',
        },
      };
      const made = await w.api<ChatRequest>('POST', `/runs/${id}/chat-requests`, proposal, token);
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      expect(made.body.spec).toMatchObject({ path: '/projects/demo/config', risk: 'low' });

      // Only the owner applies: the session's token can neither answer nor replay it.
      const self = await w.api(
        'POST',
        `/chat-requests/${made.body.id}/answer`,
        { answer: { decision: 'apply' } },
        token,
      );
      expect(self.status).toBe(403);

      const applied = await w.api<ChatRequest>('POST', `/chat-requests/${made.body.id}/answer`, {
        answer: { decision: 'apply' },
      });
      expect(applied.status, JSON.stringify(applied.body)).toBe(200);
      expect(applied.body).toMatchObject({
        state: 'answered',
        delivered_to: id,
        summary: 'applied: PATCH /projects/demo/config → 200',
        answer: { decision: 'applied', status: 200 },
      });
      const config = await w.api<{ git?: { push_max_mb?: number } }>('GET', '/projects/demo/config');
      expect(JSON.stringify(config.body)).toContain('"push_max_mb":321');
      const again = await w.api<{ error: { details: { reason: string } } }>(
        'POST',
        `/chat-requests/${made.body.id}/answer`,
        { answer: { decision: 'apply' } },
      );
      expect(again.status).toBe(409);
      expect(again.body.error.details.reason).toBe('not_pending');

      // The audit names the owner and the proposal: the call's own events carry its request id.
      const events = w.db.sqlite
        .prepare('SELECT type, actor, request_id, summary FROM events WHERE request_id = ? OR summary LIKE ?')
        .all(`chat-request.${made.body.id}`, `%proposal ${made.body.id}%`) as {
        type: string;
        actor: string;
        request_id: string | null;
        summary: string;
      }[];
      expect(events.some((e) => e.request_id === `chat-request.${made.body.id}` && e.actor === 'owner')).toBe(true);
      expect(
        events.some(
          (e) => e.actor === 'owner' && e.summary.startsWith(`owner via controller proposal ${made.body.id}: applied`),
        ),
      ).toBe(true);
      await eventually(
        async () =>
          (await texts(w, id)).some(
            (t) => t.includes(`A: [chat request ${made.body.id} answered]`) && t.includes('"decision": "applied"'),
          ),
        30_000,
        'the result as the next turn',
      );

      // Reject: the session gets the reason; nothing runs.
      const second = await w.api<ChatRequest>(
        'POST',
        `/runs/${id}/chat-requests`,
        { ...proposal, spec: { ...proposal.spec, title: 'Raise it to 999', body: { git: { push_max_mb: 999 } } } },
        token,
      );
      const rejected = await w.api<ChatRequest>('POST', `/chat-requests/${second.body.id}/answer`, {
        answer: { decision: 'reject', reason: 'too large for the node' },
      });
      expect(rejected.body).toMatchObject({
        state: 'answered',
        summary: 'rejected: too large for the node',
        answer: { decision: 'rejected', reason: 'too large for the node' },
      });
      expect(JSON.stringify((await w.api('GET', '/projects/demo/config')).body)).not.toContain('999');
      await eventually(
        async () => (await texts(w, id)).some((t) => t.includes('R: ') && t.includes('too large for the node')),
        30_000,
        'the reason as the next turn',
      );
      await w.api<Run>('POST', `/runs/${id}/stop`, {});
      await w.waitEnded(id);
    },
  );
});

describe('plans with checkboxes (VM-999)', () => {
  it(
    'the owner unticks and edits items; the session applies exactly the approved ones and reports per-item results',
    { timeout: 120_000 },
    async () => {
      world = await createWorld({
        providers: ['claude'],
        config: {
          modes: { dev: CLAUDE },
          controller: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' },
        },
      });
      const w = world;
      let token = '';
      w.onSessionStart = (spec) => {
        if (spec.labels?.['vibem.mode'] === 'controller') token = w.runToken(spec);
      };
      w.byMode.controller = JSON.stringify({ turns: [{ steps: ['Hello.'] }, { steps: ['P: {{prompt}}'] }] });
      const id = (await w.api<Run>('POST', '/projects/demo/controller', { text: 'Plan paging.' })).body.id;
      await eventually(async () => (await texts(w, id)).some((t) => t.includes('Hello.')), 30_000, 'turn 1');

      const task = (key: string, title: string, priority: number) => ({
        id: key,
        kind: 'task',
        title,
        fields: [
          { key: 'type', value: 'feature', options: ['feature', 'bug', 'chore'] },
          { key: 'priority', value: priority },
          { key: 'acceptance', value: 'Pages of 50 with a cursor', multiline: true },
        ],
      });
      const plan = {
        kind: 'plan',
        spec: {
          title: 'Paging for the runs list',
          items: [
            task('api', 'Cursor paging for GET /runs', 1),
            task('ui', 'Load more button on the runs page', 2),
            task('cli', 'vibem run ls --cursor', 3),
          ],
        },
      };
      const made = await w.api<ChatRequest>('POST', `/runs/${id}/chat-requests`, plan, token);
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const bad = await w.api<{ error: { message: string } }>('POST', `/chat-requests/${made.body.id}/answer`, {
        answer: { items: [{ id: 'api', approved: true, fields: { type: 'epic' } }] },
      });
      expect(bad.status).toBe(400);
      expect(bad.body.error.message).toContain('api.type: epic is not an option');
      const answered = await w.api<ChatRequest>('POST', `/chat-requests/${made.body.id}/answer`, {
        answer: {
          items: [
            { id: 'api', approved: true, fields: { priority: 0 } },
            { id: 'ui', approved: false },
            { id: 'cli', approved: true, title: 'vibem run ls --cursor and --all' },
          ],
        },
      });
      expect(answered.status, JSON.stringify(answered.body)).toBe(200);
      expect(answered.body.summary).toBe('2 of 3 approved (2 edited)');
      const answer = answered.body.answer as {
        approved: { id: string; title: string; fields: Record<string, unknown>; edited: string[] }[];
        declined: string[];
      };
      expect(answer.declined).toEqual(['ui']);
      expect(answer.approved.map((a) => [a.id, a.title, a.fields.priority, a.edited])).toEqual([
        ['api', 'Cursor paging for GET /runs', 0, ['priority']],
        ['cli', 'vibem run ls --cursor and --all', 3, ['title']],
      ]);
      await eventually(
        async () =>
          (await texts(w, id)).some((t) =>
            t.includes(`P: [chat request ${made.body.id} answered] Paging for the runs list → 2 of 3 approved`),
          ),
        30_000,
        'the approved items as the next turn',
      );

      // The session applies exactly the approved items (as the agent would with vibem task add) and reports back.
      const early = await w.api('POST', `/chat-requests/${made.body.id}/results`, { results: [] }, token);
      expect(early.status).toBe(400);
      const created: string[] = [];
      for (const a of answer.approved) {
        const t = await w.api<{ key: string }>(
          'POST',
          '/projects/demo/tasks',
          { title: a.title, type: a.fields.type, priority: a.fields.priority },
          token,
        );
        expect(t.status, JSON.stringify(t.body)).toBe(201);
        created.push(t.body.key);
      }
      const declinedResult = await w.api(
        'POST',
        `/chat-requests/${made.body.id}/results`,
        { results: [{ item: 'ui', status: 'applied' }] },
        token,
      );
      expect(declinedResult.status).toBe(400);
      const reported = await w.api<ChatRequest>(
        'POST',
        `/chat-requests/${made.body.id}/results`,
        {
          results: [
            { item: 'cli', status: 'failed', note: 'duplicate of an open task' },
            { item: 'api', status: 'applied', ref: created[0] },
          ],
        },
        token,
      );
      expect(reported.status, JSON.stringify(reported.body)).toBe(200);
      const fixed = await w.api<ChatRequest>(
        'POST',
        `/chat-requests/${made.body.id}/results`,
        { results: [{ item: 'cli', status: 'applied', ref: created[1] }] },
        token,
      );
      expect(fixed.body.summary).toBe('2 of 3 approved (2 edited) · 2 applied');
      expect((fixed.body.answer as { results: unknown[] }).results).toEqual([
        { item: 'api', status: 'applied', ref: created[0] },
        { item: 'cli', status: 'applied', ref: created[1] },
      ]);
      const titles = (
        await w.api<{ items: { title: string }[] }>('GET', '/projects/demo/tasks?limit=200')
      ).body.items.map((t) => t.title);
      expect(titles).toContain('vibem run ls --cursor and --all');
      expect(titles).not.toContain('Load more button on the runs page');
      await w.api<Run>('POST', `/runs/${id}/stop`, {});
      await w.waitEnded(id);
    },
  );
});

describe('diff previews (VM-1000)', () => {
  it(
    "an owner-only diff applies with the owner's rights; a plain one is approved, made by the session and reported",
    { timeout: 120_000 },
    async () => {
      world = await createWorld({
        providers: ['claude'],
        config: {
          modes: { dev: CLAUDE },
          controller: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' },
        },
      });
      const w = world;
      let token = '';
      w.onSessionStart = (spec) => {
        if (spec.labels?.['vibem.mode'] === 'controller') token = w.runToken(spec);
      };
      w.byMode.controller = JSON.stringify({
        turns: [{ steps: ['Hello.'] }, { steps: ['D1: {{prompt}}'] }, { steps: ['D2: {{prompt}}'] }],
      });
      const id = (await w.api<Run>('POST', '/projects/demo/controller', { text: 'Tune the config.' })).body.id;
      await eventually(async () => (await texts(w, id)).some((t) => t.includes('Hello.')), 30_000, 'turn 1');

      // 1. Owner-only (git.push_max_mb): the prepared call goes through the owner action flow.
      const ownerOnly = {
        kind: 'diff',
        spec: {
          title: 'Push limit of demo',
          target: 'config',
          subject: 'git.push_max_mb of project demo',
          format: 'yaml',
          before: 'git:\n  push_max_mb: 200\n',
          after: 'git:\n  push_max_mb: 400\n',
          apply: { method: 'PATCH', path: '/projects/demo/config', body: { git: { push_max_mb: 400 } } },
        },
      };
      const refused = await w.api(
        'POST',
        `/runs/${id}/chat-requests`,
        { ...ownerOnly, spec: { ...ownerOnly.spec, apply: { method: 'POST', path: '/config/danger', body: {} } } },
        token,
      );
      expect(refused.status).toBe(400);
      const first = await w.api<ChatRequest>('POST', `/runs/${id}/chat-requests`, ownerOnly, token);
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      const applied = await w.api<ChatRequest>('POST', `/chat-requests/${first.body.id}/answer`, {
        answer: { decision: 'apply' },
      });
      expect(applied.status, JSON.stringify(applied.body)).toBe(200);
      expect(applied.body).toMatchObject({
        summary: 'applied: PATCH /projects/demo/config → 200',
        answer: { decision: 'applied', status: 200 },
      });
      expect(JSON.stringify((await w.api('GET', '/projects/demo/config')).body)).toContain('"push_max_mb":400');
      await eventually(
        async () => (await texts(w, id)).some((t) => t.includes(`D1: [chat request ${first.body.id} answered]`)),
        30_000,
        'the result as the next turn',
      );

      // 2. No prepared call: Apply approves, the session makes the change with its own rights and reports it.
      const plain = {
        kind: 'diff',
        spec: {
          title: 'Duplicate threshold',
          target: 'config',
          subject: 'duplicates.threshold of project demo',
          before: 'duplicates:\n  threshold: 0.85\n',
          after: 'duplicates:\n  threshold: 0.9\n',
        },
      };
      const second = await w.api<ChatRequest>('POST', `/runs/${id}/chat-requests`, plain, token);
      const early = await w.api(
        'POST',
        `/chat-requests/${second.body.id}/results`,
        { results: [{ item: 'change', status: 'applied' }] },
        token,
      );
      expect(early.status).toBe(409);
      const approved = await w.api<ChatRequest>('POST', `/chat-requests/${second.body.id}/answer`, {
        answer: { decision: 'apply' },
      });
      expect(approved.body).toMatchObject({ summary: 'approved', answer: { decision: 'approved' } });
      await eventually(
        async () =>
          (await texts(w, id)).some((t) =>
            t.includes(`D2: [chat request ${second.body.id} answered] Duplicate threshold → approved`),
          ),
        30_000,
        'the approval as the next turn',
      );
      const made = await w.api('PATCH', '/projects/demo/config', { duplicates: { threshold: 0.9 } }, token);
      expect(made.status, JSON.stringify(made.body)).toBe(200);
      const reported = await w.api<ChatRequest>(
        'POST',
        `/chat-requests/${second.body.id}/results`,
        { results: [{ item: 'change', status: 'applied', note: 'config version 3' }] },
        token,
      );
      expect(reported.status, JSON.stringify(reported.body)).toBe(200);
      expect(reported.body.summary).toBe('approved · applied: config version 3');
      const wrongItem = await w.api(
        'POST',
        `/chat-requests/${second.body.id}/results`,
        { results: [{ item: 'other', status: 'applied' }] },
        token,
      );
      expect(wrongItem.status).toBe(400);

      // 3. Reject: the reason goes to the session; nothing changes.
      const third = await w.api<ChatRequest>('POST', `/runs/${id}/chat-requests`, ownerOnly, token);
      const rejected = await w.api<ChatRequest>('POST', `/chat-requests/${third.body.id}/answer`, {
        answer: { decision: 'reject', reason: 'keep 400' },
      });
      expect(rejected.body.summary).toBe('rejected: keep 400');
      await w.api<Run>('POST', `/runs/${id}/stop`, {});
      await w.waitEnded(id);
    },
  );
});

describe('progress cards (VM-1001)', () => {
  it(
    'the controller follows a job in a card; when it ends the session gets the finish message with the outcome',
    { timeout: 120_000 },
    async () => {
      world = await createWorld({
        providers: ['claude'],
        config: {
          modes: { dev: CLAUDE },
          controller: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' },
        },
      });
      const w = world;
      let token = '';
      w.onSessionStart = (spec) => {
        if (spec.labels?.['vibem.mode'] === 'controller') token = w.runToken(spec);
      };
      w.byMode.controller = JSON.stringify({ turns: [{ steps: ['Hello.'] }, { steps: ['P1: {{prompt}}'] }] });
      const id = (await w.api<Run>('POST', '/projects/demo/controller', { text: 'Sync the packages.' })).body.id;
      await eventually(async () => (await texts(w, id)).some((t) => t.includes('Hello.')), 30_000, 'turn 1');

      // A job of the project (on a node, so the master's worker leaves it to the test).
      const project = w.db.repos.projects.list().find((p) => p.slug === 'demo')!;
      const job = w.db.repos.jobs.create({
        kind: 'package_sync',
        scope: 'project',
        project_id: project.id,
        runs_on: 'node',
        created_by: 'owner',
      });
      w.db.repos.jobs.update(job.id, { status: 'running', started_at: new Date().toISOString() });
      w.db.repos.jobs.appendLog(job.id, 1, 'installing jq');
      const card = await w.api<ChatRequest>(
        'POST',
        `/runs/${id}/chat-requests`,
        { kind: 'progress', spec: { ref: { type: 'job', id: job.id }, what: 'jq for the deploy scripts' } },
        token,
      );
      expect(card.status, JSON.stringify(card.body)).toBe(201);
      const live = await w.api<{ status: string; log: string[]; can_stop: boolean }>(
        'GET',
        `/chat-requests/${card.body.id}/progress`,
      );
      expect(live.body).toMatchObject({ status: 'running', log: ['installing jq'], can_stop: true });

      // Stop on the card (the jobs API): the job ends, the card is answered and the session hears the outcome.
      expect((await w.api('POST', `/jobs/${job.id}/cancel`, {})).status).toBe(200);
      await eventually(
        async () =>
          (await texts(w, id)).some((t) =>
            t.includes(`P1: [chat request ${card.body.id} finished] Job package_sync → cancelled`),
          ),
        30_000,
        'the finish message as the next turn',
      );
      const done = (await w.api<ChatRequest>('GET', `/chat-requests/${card.body.id}`)).body;
      expect(done).toMatchObject({
        state: 'answered',
        resolved_by: 'system',
        delivered_to: id,
        answer: { status: 'cancelled', ok: false, retries: 0 },
      });
      await w.api<Run>('POST', `/runs/${id}/stop`, {});
      await w.waitEnded(id);
    },
  );
});

describe('follow-ups (VM-1002)', () => {
  it(
    'a controller registers a follow-up on an event and one on a time; each wakes the sleeping session with its ' +
      'instruction, and the session reports its result on the card',
    { timeout: 150_000 },
    async () => {
      world = await createWorld({
        providers: ['claude'],
        config: {
          modes: { dev: CLAUDE },
          controller: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low' },
        },
      });
      const w = world;
      let token = '';
      w.onSessionStart = (spec) => {
        if (spec.labels?.['vibem.mode'] === 'controller') token = w.runToken(spec);
      };
      w.byMode.controller = JSON.stringify({
        turns: [{ steps: ['Hello.'] }, { steps: ['F1: {{prompt}}'] }, { steps: ['F2: {{prompt}}'] }],
      });
      const id = (await w.api<Run>('POST', '/projects/demo/controller', { text: 'Check VM-806 after the push.' })).body
        .id;
      await eventually(async () => (await texts(w, id)).some((t) => t.includes('Hello.')), 30_000, 'turn 1');
      const task = await w.addTask('Push through the git proxy');

      // On an event: the task done. Registered with the session's own token, listed in its chat.
      const onEvent = await w.api<ChatRequest>(
        'POST',
        `/runs/${id}/chat-requests`,
        {
          kind: 'follow_up',
          spec: { when: { on: 'task_done', task: task.key }, instruction: 'Verify the push on main.' },
        },
        token,
      );
      expect(onEvent.status, JSON.stringify(onEvent.body)).toBe(201);
      const listed = await w.api<{ items: ChatRequest[] }>('GET', `/runs/${id}/chat-requests?state=pending`);
      expect(listed.body.items.map((r) => [r.kind, r.id])).toEqual([['follow_up', onEvent.body.id]]);

      // The session sleeps; the owner finishes the task: the follow-up fires and wakes it with the instruction.
      expect((await w.api<Run>('POST', `/runs/${id}/control`, { action: 'sleep' })).status).toBe(200);
      await status(w, id, ['idle']);
      expect((await w.api('POST', `/tasks/${task.key}/done`, {})).status).toBe(200);
      await eventually(
        async () =>
          (await texts(w, id)).some(
            (t) =>
              t.includes(
                `F1: [follow-up ${onEvent.body.id} fired] Follow-up: ${task.key} done → ${task.key} is done`,
              ) && t.includes('Verify the push on main.'),
          ),
        30_000,
        'the instruction as the resumed turn',
      );
      // The result on the card, reported with the session's token.
      const reported = await w.api<ChatRequest>(
        'POST',
        `/chat-requests/${onEvent.body.id}/results`,
        { results: [{ item: 'result', status: 'applied', note: 'verified on main' }] },
        token,
      );
      expect(reported.status, JSON.stringify(reported.body)).toBe(200);
      expect(reported.body).toMatchObject({
        state: 'answered',
        delivered_to: id,
        summary: `fired: ${task.key} is done · result applied: verified on main`,
      });

      // On a time: two seconds from now, asleep again; its own timer fires it.
      const at = new Date(Date.now() + 2000).toISOString();
      const onTime = await w.api<ChatRequest>(
        'POST',
        `/runs/${id}/chat-requests`,
        { kind: 'follow_up', spec: { when: { on: 'time', at }, instruction: 'Look at the queue.' } },
        token,
      );
      expect(onTime.status, JSON.stringify(onTime.body)).toBe(201);
      await eventually(async () => (await w.api<Run>('GET', `/runs/${id}`)).body.status === 'running', 30_000, 'up');
      expect((await w.api<Run>('POST', `/runs/${id}/control`, { action: 'sleep' })).status).toBe(200);
      await status(w, id, ['idle']);
      await eventually(
        async () => (await texts(w, id)).some((t) => t.includes(`F2: [follow-up ${onTime.body.id} fired]`)),
        30_000,
        'the timed follow-up as the next turn',
      );
      expect((await w.api<ChatRequest>('GET', `/chat-requests/${onTime.body.id}`)).body).toMatchObject({
        state: 'answered',
        resolved_by: 'system',
        answer: { met: true },
      });
      await w.api<Run>('POST', `/runs/${id}/stop`, {});
      await w.waitEnded(id);
    },
  );
});
