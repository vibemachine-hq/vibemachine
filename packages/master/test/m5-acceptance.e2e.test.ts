// M5 acceptance (ROADMAP M5, task 450): the owner asks the global controller for a new project by description; it
// proposes first and creates nothing, then — after the owner's OK — creates the project, its milestones and tasks with
// acceptance; a controller refresh keeps the working state; the new project's own controller plans through `vibem`.
//
// Two worlds run the same scenario:
// - mock (default suite): the mock Codex CLI as local processes, its turns scripted below — checks the platform side;
// - real (opt-in; spends a little of the owner's Codex limits — CLAUDE.md rule 5):
//     VIBEM_IT_DOCKER=1 VIBEM_IT_REAL=codex pnpm vitest run packages/master/test/m5-acceptance.e2e.test.ts
//   the real `codex` (gpt-6-luna, effort low) in vibemachine-run:dev with the owner's node login `codex-pi`, the
//   built-in controller harness and skills deciding what to do. Five turns in four sessions.
// Takeover/release and manual chats are covered on the same platform by scenarios-m5.e2e.test.ts (mock provider).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Milestone, Project, Run, Task } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, type World } from './scenarios/world.js';

const realEnabled =
  process.env.VIBEM_IT_DOCKER === '1' && (process.env.VIBEM_IT_REAL ?? '').split(',').includes('codex');
const HOST_DATA = join(homedir(), '.local', 'share', 'vibemachine', 'node');

const ASK = 'I want a small CLI that converts CSV to JSON. Keep it small.';
const OK = 'OK, looks good — go ahead and create it.';
const RECALL = 'Which project did we set up in this chat? Reply with its slug only.';
const PLAN =
  'Add one task to this project: a --pretty flag that indents the JSON output, with acceptance criteria. Then reply "added".';

/** The mock controller: the same turns a well-behaved model takes, matched by the owner's message. */
const MOCK_SCENARIO = JSON.stringify({
  // A resumed or refreshed session's prompt carries earlier context too: the specific turns come first.
  turns: [
    { match: 'slug only', steps: ['csv2json'] },
    {
      match: 'pretty flag',
      steps: [
        { shell: 'vibem task add "Add a --pretty flag" --acc "the --pretty flag indents the output by 2 spaces"' },
        'added',
      ],
    },
    {
      match: 'converts CSV to JSON',
      steps: [
        'Proposal: **csv2json** — a CLI that reads CSV and prints JSON. Milestone M1 "Converter" (acceptance: a CSV file converts to a JSON array). Tasks: parse CSV, print JSON. OK to create it?',
      ],
    },
    {
      match: 'go ahead',
      steps: [
        { shell: 'vibem project new "csv2json" --description "CLI that converts CSV to JSON"' },
        { shell: 'vibem milestone add "M1 Converter" -p csv2json --acc "a CSV file converts to a JSON array"' },
        { shell: 'vibem task add "Parse CSV" -p csv2json --acc "quoted fields are parsed"' },
        { shell: 'vibem task add "Print JSON" -p csv2json --acc "rows print as a JSON array of objects"' },
        'Created csv2json with one milestone and two tasks.',
      ],
    },
  ],
});

let world: World | undefined;
const runIds: string[] = [];
afterEach(async () => {
  if (world) {
    for (const id of runIds) await world.api('POST', `/runs/${id}/stop`, {}).catch(() => undefined);
    if (realEnabled) {
      for (const id of runIds) {
        const ids = execFileSync('docker', ['ps', '-aq', '--filter', `label=vibem.run=${id}`], { encoding: 'utf8' })
          .split('\n')
          .filter(Boolean);
        if (ids.length) execFileSync('docker', ['rm', '-f', ...ids]);
      }
    }
    await world.close();
  }
  world = undefined;
  runIds.length = 0;
});

interface TranscriptEvent {
  kind: string;
  text?: string;
  summary?: string;
}

async function events(w: World, id: string): Promise<TranscriptEvent[]> {
  const t = await w.api<{ items: { events?: TranscriptEvent[] }[] }>('GET', `/runs/${id}/transcript?limit=1000`);
  return t.body.items.flatMap((i) => i.events ?? []);
}

/** Final answers of a session's turns (one `result` event per turn). */
async function answers(w: World, id: string): Promise<string[]> {
  const out: string[] = [];
  let texts: string[] = [];
  for (const e of await events(w, id)) {
    if (e.kind === 'text' && e.text) texts.push(e.text);
    if (e.kind === 'result') {
      out.push(texts.join('\n') || (e.summary ?? ''));
      texts = [];
    }
  }
  return out;
}

/** Waits until session `id` has answered `n` turns; fails early when the session ends without it. */
async function answered(w: World, id: string, n: number, ms: number): Promise<string> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await answers(w, id);
    if (got.length >= n) return got[n - 1]!;
    const run = w.db.repos.runs.get(id) as Run | undefined;
    if (run?.ended_at || Date.now() > end) {
      throw new Error(`turn ${n} of ${id} not answered (${run?.status}: ${run?.reason})\n${w.diagnose(run)}`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function projects(w: World): Promise<Project[]> {
  return (await w.api<{ items: Project[] }>('GET', '/projects?limit=100')).body.items;
}

for (const real of [false, true]) {
  describe.skipIf(real && !realEnabled)(`M5 acceptance (${real ? 'real Codex' : 'mock'})`, () => {
    it(
      'global controller: proposal first, setup after OK, refresh keeps the state; the project controller plans',
      { timeout: real ? 2_400_000 : 120_000 },
      async () => {
        const turnMs = real ? 600_000 : 30_000;
        const gateway = real
          ? (
              JSON.parse(execFileSync('docker', ['network', 'inspect', 'bridge'], { encoding: 'utf8' })) as {
                IPAM: { Config: { Gateway: string }[] };
              }[]
            )[0]!.IPAM.Config[0]!.Gateway
          : undefined;
        world = await createWorld({
          hostRepos: true,
          ...(real
            ? {
                real: {
                  provider: 'codex' as const,
                  model: 'gpt-6-luna',
                  image: 'vibemachine-run:dev',
                  host: gateway!,
                  hostData: HOST_DATA,
                  account: 'codex-pi',
                },
              }
            : { providers: ['codex' as const] }),
        });
        const w = world;
        if (!real) w.byMode.controller = MOCK_SCENARIO;
        // Every project (the internal one and those the controller creates) inherits the global config.
        const profile = real
          ? { provider: 'codex', model: 'gpt-6-luna', effort: 'low', max_run_minutes: 15 }
          : { provider: 'codex', model: 'mock', effort: 'low', max_run_minutes: 2 };
        w.db.repos.config.put({
          ...((w.db.repos.config.get()?.data ?? {}) as Record<string, unknown>),
          modes: { dev: profile, test: profile, merge: profile },
          controller: { provider: profile.provider, model: profile.model, effort: profile.effort },
          resources: real ? { mem_limit_mb: 1024, cpus: 1, pids: 256 } : { mem_limit_mb: 512, cpus: 1, pids: 128 },
        } as never);
        const record: string[] = [];
        const before = (await projects(w)).map((p) => p.slug).sort();

        // 1. Proposal: the first answer proposes and creates nothing.
        const started = await w.api<Run>('POST', '/controller', { text: ASK });
        expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
        const id = started.body.id;
        runIds.push(id);
        const proposal = await answered(w, id, 1, turnMs);
        record.push(`owner: ${ASK}`, `controller: ${proposal}`);
        expect((await projects(w)).map((p) => p.slug).sort(), proposal).toEqual(before);
        expect(proposal.length).toBeGreaterThan(40);

        // 2. Owner OK → project (product) + milestones + tasks with acceptance.
        expect((await w.api('POST', '/controller', { text: OK })).status).toBeLessThan(300);
        const done = await answered(w, id, 2, turnMs);
        record.push(`owner: ${OK}`, `controller: ${done}`);
        const created = (await projects(w)).filter((p) => !before.includes(p.slug));
        expect(created, done).toHaveLength(1);
        const project = created[0]!;
        expect(project.kind ?? 'product').toBe('product');
        const milestones = (await w.api<{ items: Milestone[] }>('GET', `/projects/${project.slug}/milestones`)).body
          .items;
        const tasks = (await w.api<{ items: Task[] }>('GET', `/projects/${project.slug}/tasks?limit=100`)).body.items;
        record.push(
          `project ${project.slug} (${project.kind ?? 'product'}): ${project.name} — ${project.description ?? ''}`,
          ...milestones.map((m) => `  milestone ${m.key ?? m.id} ${m.title} acc=${JSON.stringify(m.acceptance ?? [])}`),
          ...tasks.map((t) => `  task ${t.key} ${t.title} acc=${JSON.stringify(t.acceptance)} deps=${t.depends_on}`),
        );
        expect(milestones.length, record.join('\n')).toBeGreaterThanOrEqual(1);
        expect(tasks.length, record.join('\n')).toBeGreaterThanOrEqual(1);
        for (const t of tasks) expect(t.acceptance.length, `${t.key} ${t.title}`).toBeGreaterThan(0);

        // 3. Refresh: the session ends after its summary; the next message starts a new one that still knows.
        await expect
          .poll(() => (w.db.repos.runs.get(id) as Run).status, { timeout: 60_000 })
          .toMatch(/^(running|idle)$/);
        const refreshed = await w.api<Run>('POST', '/controller/refresh');
        expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(200);
        await w.waitEnded(id);
        // The refresh summary carries the owner's messages and the controller's answers (Codex: the turns' text).
        const internal = w.db.repos.projects.list().find((p) => p.internal)!;
        const summary = w.db.repos.memory
          .list(internal.id, { kind: 'run_summary', tag: 'refresh', current_only: true })
          .find((m) => m.tags.includes(`run:${id.toLowerCase()}`));
        expect(summary?.body).toContain(OK);
        expect(summary?.body).toContain(done.trim().replace(/\s+/g, ' ').slice(0, 200));
        const again = await w.api<Run>('POST', '/controller', { text: RECALL });
        expect(again.status, JSON.stringify(again.body)).toBeLessThan(300);
        expect(again.body.id).not.toBe(id);
        runIds.push(again.body.id);
        const recalled = await answered(w, again.body.id, 1, turnMs);
        record.push('(refresh)', `owner: ${RECALL}`, `controller: ${recalled}`);
        expect(recalled, `${record.join('\n')}\n--- refresh summary:\n${summary?.body ?? ''}`).toContain(project.slug);

        // 4. The project's own controller plans through vibem in its project.
        const said = await w.api<Run>('POST', `/projects/${project.slug}/controller`, { text: PLAN });
        expect(said.status, JSON.stringify(said.body)).toBeLessThan(300);
        runIds.push(said.body.id);
        const planned = await answered(w, said.body.id, 1, turnMs);
        record.push(`owner → ${project.slug} controller: ${PLAN}`, `controller: ${planned}`);
        const after = (await w.api<{ items: Task[] }>('GET', `/projects/${project.slug}/tasks?limit=100`)).body.items;
        const pretty = after.find((t) => /pretty/i.test(t.title) && !tasks.some((x) => x.id === t.id));
        expect(pretty, `${record.join('\n')}\n${w.diagnose(w.db.repos.runs.get(said.body.id) as Run)}`).toBeDefined();
        expect(pretty!.acceptance.length).toBeGreaterThan(0);
        expect(pretty!.source).not.toBe('owner');
        record.push(`  task ${pretty!.key} ${pretty!.title} acc=${JSON.stringify(pretty!.acceptance)}`);

        // No secrets in the transcripts: neither the owner token nor the account's tokens (JWTs) nor run tokens.
        const secrets = [w.owner];
        if (real) {
          const auth = readFileSync(join(HOST_DATA, 'accounts', 'codex-pi', 'codex', 'auth.json'), 'utf8');
          secrets.push(...[...auth.matchAll(/"([A-Za-z0-9_\-.]{40,})"/g)].map((m) => m[1]!));
        }
        for (const runId of runIds) {
          const raw = JSON.stringify((await w.api('GET', `/runs/${runId}/transcript?format=raw&limit=1000`)).body);
          for (const s of secrets) expect(raw.includes(s), `secret in the transcript of ${runId}`).toBe(false);
          expect(raw).not.toMatch(/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/);
          expect(raw).not.toMatch(/vibem_[a-z]+_[A-Za-z0-9]{20,}/);
        }
        const usage = runIds.map((r) => {
          const run = w.db.repos.runs.get(r) as Run;
          return `${run.mode} ${run.id} ${run.provider}/${run.model} in=${run.usage.input} out=${run.usage.output}`;
        });
        if (real) process.stdout.write(`\nM5 acceptance (task 450):\n${record.join('\n')}\n${usage.join('\n')}\n`);
      },
    );
  });
}

// Task 524: the refresh summary of the global controller lists only its internal project's open items, so a project it
// created survives a refresh only when the model's last answer happened to name it (real Codex run, test session 56:
// "I can't determine the project slug from the run summary provided."). Here the controller's answer does not name the
// project; the summary outside the quoted owner messages/answers must still carry it (its "Changed in this session" and
// "Projects" sections).
describe('M5 refresh keeps projects the global controller created (task 524)', () => {
  it(
    'the refresh summary names the created project even when the last answer does not',
    { timeout: 120_000 },
    async () => {
      world = await createWorld({ hostRepos: true, providers: ['codex' as const] });
      const w = world;
      w.byMode.controller = JSON.stringify({
        turns: [
          {
            match: 'converts CSV to JSON',
            steps: ['Proposal: a small CSV to JSON CLI with one milestone. OK to create it?'],
          },
          {
            match: 'go ahead',
            steps: [
              { shell: 'vibem project new "csv2json" --description "CLI that converts CSV to JSON"' },
              { shell: 'vibem task add "Parse CSV" -p csv2json --acc "quoted fields are parsed"' },
              'Done — everything is set up as proposed.',
            ],
          },
        ],
      });
      const profile = { provider: 'codex', model: 'mock', effort: 'low', max_run_minutes: 2 };
      w.db.repos.config.put({
        ...((w.db.repos.config.get()?.data ?? {}) as Record<string, unknown>),
        modes: { dev: profile, test: profile, merge: profile },
        controller: { provider: profile.provider, model: profile.model, effort: profile.effort },
        resources: { mem_limit_mb: 512, cpus: 1, pids: 128 },
      } as never);
      const started = await w.api<Run>('POST', '/controller', { text: ASK });
      expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
      const id = started.body.id;
      runIds.push(id);
      await answered(w, id, 1, 30_000);
      expect((await w.api('POST', '/controller', { text: OK })).status).toBeLessThan(300);
      await answered(w, id, 2, 30_000);
      expect((await projects(w)).map((p) => p.slug)).toContain('csv2json');
      await expect.poll(() => (w.db.repos.runs.get(id) as Run).status, { timeout: 60_000 }).toMatch(/^(running|idle)$/);
      expect((await w.api<Run>('POST', '/controller/refresh')).status).toBe(200);
      await w.waitEnded(id);
      const internal = w.db.repos.projects.list().find((p) => p.internal)!;
      const summary = w.db.repos.memory
        .list(internal.id, { kind: 'run_summary', tag: 'refresh', current_only: true })
        .find((m) => m.tags.includes(`run:${id.toLowerCase()}`));
      expect(summary).toBeDefined();
      // Drop the quoted sections (owner's messages, the controller's answers): what is left is the platform's own state.
      const own = summary!.body.replace(/### (Owner's last messages|Your last answers)\n(- .*\n?)*/g, '');
      expect(own).toContain('csv2json');
      expect(own).toMatch(/### Changed in this session\n- project csv2json \([^)]*\): created; tasks [A-Z0-9]+-1/);
      expect(own).toMatch(/### Projects\n(- .*\n)*- csv2json — /);
    },
  );
});
