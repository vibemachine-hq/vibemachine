// `--if-version` on the commands that remove or close one versioned entity (task VM-2949): a stale version is a
// conflict and changes nothing, the current one goes through.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
let runId: string;
beforeAll(async () => {
  m = await startTestMaster();
  const project = m.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  runId = m.db.repos.runs.create({
    project_id: project.id,
    mode: 'test',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never).id;
  expect((await vibem(['config', 'set', 'workflow.max_dev_runs', '2', '-p', 'shop'])).code).toBe(0);
  expect((await vibem(['task', 'add', 'Side work', '--label', 'side'])).code).toBe(0);
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[], stdin?: string) {
  const io = fakeIO({
    env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, VIBEM_PROJECT: 'shop' },
    ...(stdin !== undefined ? { stdin } : {}),
  });
  io.bytes.set('note.txt', new TextEncoder().encode('hello'));
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
}

const PIPELINE = 'name: smoke\ntriggers: [{type: manual}]\nsteps: [{name: build, target: {node: {}}, run: make}]\n';

interface Case {
  /** Creates the entity; the command's argument is `name`, else the ULID it prints. */
  add: string[];
  stdin?: string;
  name?: string;
  write: string[];
  writeStdin?: string;
}

const CASES: Case[] = [
  { add: ['pipeline', 'add', '-f', '-'], stdin: PIPELINE, name: 'smoke', write: ['pipeline', 'rm'] },
  {
    add: ['automation', 'add', 'rule', '--on', 'task.updated', '--do', 'create_task', '--title', 'Check'],
    write: ['automation', 'rm'],
  },
  { add: ['schedule', 'add', 'deps', '--cron', '@daily', '--do', 'event'], name: 'deps', write: ['schedule', 'rm'] },
  { add: ['runbook', 'add', 'tidy', '--steps', 'tidy up'], name: 'tidy', write: ['runbook', 'rm'] },
  { add: ['mcp', 'add', 'docs', '--url', 'https://docs.example.com/mcp'], name: 'docs', write: ['mcp', 'rm'] },
  { add: ['artifact', 'add', 'note.txt', '--run', 'RUN'], write: ['artifact', 'rm'] },
  { add: ['token', 'new', 'owner', '--name', 'ci'], write: ['token', 'rm'] },
  { add: ['node', 'token', 'create', '--name', 'deck'], write: ['node', 'token', 'rm'] },
  {
    add: ['lane', 'open', 'Side', '--label', 'side', '--path', 'side/**', '--why', 'own directory'],
    name: 'A',
    write: ['lane', 'close'],
  },
  { add: ['milestone', 'add', 'Core', '--key', 'M1'], name: 'M1', write: ['milestone', 'check', '--passed'] },
  { add: ['secret', 'set', 'API_KEY'], stdin: 'one', name: 'API_KEY', write: ['secret', 'set'], writeStdin: 'two' },
];

describe('--if-version (VM-2949)', () => {
  it.each(CASES.map((c) => [c.write.join(' '), c] as const))('%s', async (_name, c) => {
    const add = await vibem(
      c.add.map((a) => (a === 'RUN' ? runId : a)),
      c.stdin,
    );
    expect(add.code, add.err).toBe(0);
    const ref = c.name ?? /\b[0-9A-HJKMNP-TV-Z]{26}\b/.exec(add.out)![0];
    const stale = await vibem([...c.write, ref, '--if-version', '99'], c.writeStdin);
    expect(stale.code, stale.out).toBe(1);
    const current = /retry with --if-version (\d+)/.exec(stale.err)?.[1];
    expect(current, stale.err).toBeDefined();
    // The conflict changed nothing: the entity is still there, at the version the conflict named.
    const ok = await vibem([...c.write, ref, '--if-version', current!], c.writeStdin);
    expect(ok.code, ok.err).toBe(0);
  });
});
