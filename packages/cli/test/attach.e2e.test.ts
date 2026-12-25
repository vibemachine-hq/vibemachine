// `--attach <file>` on the message commands (task 551): the file reaches the master's `attachments` field, the master
// validates and stores it (artifact of the run) and hands it to the node; a missing or too large file fails before
// anything is sent.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { NodeAttachment, Run } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

// A 1×1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

let m: TestMaster;
/** What the fake node dispatcher received: [kind, text, attachments]. */
const sent: [string, string, NodeAttachment[]][] = [];

beforeAll(async () => {
  m = await startTestMaster();
  // A node dispatcher that records the messages instead of reaching a node.
  m.app.runs!.setDispatcher({
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(true),
    input: (_run, text, attachments = []) => {
      sent.push(['input', text, attachments]);
      return Promise.resolve();
    },
    resume: (_run, text, attachments = []) => {
      sent.push(['resume', text, attachments]);
      return Promise.resolve();
    },
    steer: (_run, text, _by, attachments = []) => {
      sent.push(['steer', text, attachments]);
      return Promise.resolve();
    },
  });
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[], files: Record<string, Uint8Array> = {}) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  for (const [path, data] of Object.entries(files)) io.bytes.set(path, data);
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

function runningRun(projectId: string, mode: Run['mode']): Run {
  const node = m.db.repos.nodes.create({
    name: `n-${projectId.slice(-6).toLowerCase()}-${mode}`,
    arch: 'arm64',
    vibem_version: '0.0.0',
  } as never);
  const run = m.db.repos.runs.create({
    project_id: projectId,
    mode,
    node_id: node.id,
    provider: 'claude',
    model: 'claude-haiku-5-5',
    effort: 'low',
  });
  return m.db.repos.runs.update(run.id, { status: 'running' }) as Run;
}

describe('vibem --attach (task 551)', () => {
  it('run say, run steer and controller say send the files; the master stores and delivers them', async () => {
    const project = m.db.repos.projects.create({ slug: 'attach', name: 'Attach' });
    const chat = runningRun(project.id, 'chat');
    const files = { '/tmp/shot.png': PNG, 'logs/build.log': new TextEncoder().encode('npm ERR! code 1\n') };

    const say = await vibem(
      ['run', 'say', chat.id, 'Why does it fail?', '--attach', '/tmp/shot.png', '--attach', 'logs/build.log'],
      files,
    );
    expect(say.code, say.err.join('\n')).toBe(0);
    expect(say.out).toEqual([`${chat.id} message delivered`]);
    const [kind, text, attachments] = sent.at(-1)!;
    expect(kind).toBe('input');
    expect(text).toContain('Why does it fail?');
    expect(attachments.map((a) => [a.kind, a.mime, a.path.replace(/^attachments\/[\d-]+\/\d{6}-/, '')])).toEqual([
      ['image', 'image/png', 'shot.png'],
      ['file', 'text/plain', 'build.log'],
    ]);
    expect(Buffer.from(attachments[0]!.data!, 'base64').equals(PNG)).toBe(true);
    // Stored as artifacts of the run (kind `attachment`).
    const artifacts = m.db.repos.artifacts.list({ run_id: chat.id });
    expect(artifacts.map((a) => [a.kind, a.mime]).sort()).toEqual([
      ['attachment', 'image/png'],
      ['attachment', 'text/plain'],
    ]);

    // Text may be empty when files are attached.
    const steer = await vibem(['run', 'steer', chat.id, '', '--attach', '/tmp/shot.png'], files);
    expect(steer.code, steer.err.join('\n')).toBe(0);
    expect(sent.at(-1)![0]).toBe('steer');
    expect(sent.at(-1)![2].map((a) => a.kind)).toEqual(['image']);

    const controller = runningRun(project.id, 'controller');
    const ctl = await vibem(['controller', 'say', 'See this', '-p', 'attach', '--attach', '/tmp/shot.png'], files);
    expect(ctl.code, ctl.err.join('\n')).toBe(0);
    expect(ctl.out[0]).toMatch(new RegExp(`^${controller.id} message delivered`));
    expect(sent.at(-1)![2].map((a) => a.mime)).toEqual(['image/png']);
  });

  it('a missing or too large file fails before anything is sent; no message and no files is a usage error', async () => {
    const project = m.db.repos.projects.create({ slug: 'attach-err', name: 'Attach err' });
    const chat = runningRun(project.id, 'chat');
    const before = sent.length;

    const missing = await vibem(['run', 'say', chat.id, 'hi', '--attach', 'nope.png']);
    expect(missing.code).toBe(1);
    expect(missing.err).toEqual(['vibem: cannot attach nope.png: no such file']);

    const big = await vibem(['run', 'say', chat.id, 'hi', '--attach', 'big.bin'], {
      'big.bin': new Uint8Array(25 * 1024 * 1024),
    });
    expect(big.code).toBe(1);
    // Over 2 MB the file is streamed to POST /uploads (VM-2106); the master refuses it against the project's
    // file limit (default 10 MB) before any message is sent.
    expect(big.err.join('\n')).toMatch(/big\.bin is larger than 10 MB \(config attachments\.file_max_mb\)/);

    expect((await vibem(['run', 'say', chat.id, ''])).code).toBe(2);
    expect(sent.length).toBe(before);

    // Quick create reads the files first: a missing one leaves no project behind.
    const quick = await vibem(['project', 'new', 'Fix the TV', '--workshop', '--chat', 'hi', '--attach', 'gone.txt']);
    expect(quick.code).toBe(1);
    expect(quick.err).toEqual(['vibem: cannot attach gone.txt: no such file']);
    expect(m.db.repos.projects.list().some((p) => p.name === 'Fix the TV')).toBe(false);
    expect((await vibem(['project', 'new', 'Other', '--attach', 'gone.txt'])).code).toBe(2);
  });
});

describe('task attachments from the CLI (task VM-149)', () => {
  it('task attach sends files to a task; task add --attach creates the task with them; a missing file creates nothing', async () => {
    const project = m.db.repos.projects.create({ slug: 'tattach', name: 'TAttach' });
    const task = m.db.repos.tasks.create({ project_id: project.id, title: 'Layout bug' } as never);
    const files = { '/tmp/shot.png': PNG, 'notes/repro.md': new TextEncoder().encode('1. open cart\n') };
    const attach = await vibem(['task', 'attach', task.key, '/tmp/shot.png', 'notes/repro.md'], files);
    expect(attach.code, attach.err.join('\n')).toBe(0);
    expect(attach.out).toHaveLength(2);
    expect(attach.out[0]).toMatch(/^attached\s+\d{6}-shot\.png\s+screenshot\s+1 KB\s+\w{26}$/);
    expect(attach.out[1]).toMatch(/^attached\s+\d{6}-repro\.md\s+attachment/);
    const stored = m.db.repos.artifacts.list({ project_id: project.id });
    expect(stored.map((a) => [a.run_id, a.task_ids, a.kind])).toEqual([
      [null, [task.id], 'screenshot'],
      [null, [task.id], 'attachment'],
    ]);

    const add = await vibem(
      ['task', 'add', 'Checkout 500', '-p', 'tattach', '--attach', '/tmp/shot.png', '--json'],
      files,
    );
    expect(add.code, add.err.join('\n')).toBe(0);
    const made = JSON.parse(add.out.join('\n')) as { id: string; key: string; attachments: { kind: string }[] };
    expect(made.attachments.map((a) => a.kind)).toEqual(['screenshot']);
    expect(
      m.db.repos.artifacts.list({ project_id: project.id }).filter((a) => a.task_ids.includes(made.id)),
    ).toHaveLength(1);

    const before = m.db.repos.tasks.list(project.id as never).length;
    const missing = await vibem(['task', 'add', 'Nope', '-p', 'tattach', '--attach', '/tmp/missing.png'], files);
    expect(missing.code).not.toBe(0);
    expect(missing.err.join('\n')).toContain('cannot attach /tmp/missing.png: no such file');
    expect(m.db.repos.tasks.list(project.id as never).length).toBe(before);
    expect((await vibem(['task', 'attach', task.key], files)).code).not.toBe(0);
  });
});

describe('task files in a run (task VM-150)', () => {
  it('vibem next names the attached files; vibem task files saves them into attachments/task-<KEY>/', async () => {
    const project = m.db.repos.projects.create({ slug: 'tfiles', name: 'TFiles' });
    const task = m.db.repos.tasks.create({ project_id: project.id, title: 'Badge', status: 'ready' } as never);
    const files = { '/tmp/shot.png': PNG, 'cart.log': new TextEncoder().encode('badge=3\n') };
    expect((await vibem(['task', 'attach', task.key, '/tmp/shot.png', 'cart.log'], files)).code).toBe(0);

    // `next` is the agents' command: a project controller token here.
    const ctl = m.tokens.create({ scope: `controller:${project.id}` }).secret;
    const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: ctl } });
    const nextCode = await main(['next', '-p', 'tfiles'], io);
    expect(nextCode, io.stderr.join('\n')).toBe(0);
    const out = io.stdout.join('\n');
    expect(out).toContain(`${task.key} Badge`);
    expect(out).toMatch(/Attached files \(2\): \d{6}-shot\.png, \d{6}-cart\.log/);
    expect(out).toContain(`\`vibem task files ${task.key}\` saves them into attachments/task-${task.key}/`);

    const get = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
    const filesCode = await main(['task', 'files', task.key], get);
    expect(filesCode, get.stderr.join('\n')).toBe(0);
    const saved = [...get.bytes.keys()].filter((k) => k.startsWith(`attachments/task-${task.key}/`)).sort();
    expect(saved).toHaveLength(2);
    expect(Buffer.from(get.bytes.get(saved.find((k) => k.endsWith('shot.png'))!)!).equals(PNG)).toBe(true);
    expect(new TextDecoder().decode(get.bytes.get(saved.find((k) => k.endsWith('cart.log'))!))).toBe('badge=3\n');
    expect(get.stdout[0]).toMatch(new RegExp(`^saved attachments/task-${task.key}/\\d{6}-shot\\.png \\(screenshot, `));

    // A name in another script: kept in the list and the download, the workspace file in ASCII (VM-2648).
    const act = m.db.repos.tasks.create({ project_id: project.id, title: 'Act' } as never);
    const pdf = { 'Договор поставки.pdf': PNG.subarray(0, 4), 'Договор возврата.pdf': PNG.subarray(0, 5) };
    expect((await vibem(['task', 'attach', act.key, ...Object.keys(pdf)], pdf)).code).toBe(0);
    const uni = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
    expect(await main(['task', 'files', act.key], uni)).toBe(0);
    expect(uni.bytes.size).toBe(2);
    for (const k of uni.bytes.keys()) expect(k).toMatch(/\/\d{6}-[0-9a-f]{8}\.pdf$/);
    expect(uni.stdout.join('\n')).toMatch(/ — named "\d{6}-Договор поставки\.pdf"/);
    const stored = m.db.repos.artifacts!.list({ project_id: project.id }).find((a) => a.name.includes('возврата'))!;
    const res = await fetch(`${m.url}/api/v1/artifacts/${stored.id}/content`, {
      headers: { authorization: `Bearer ${m.owner}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toContain(`filename*=UTF-8''${encodeURIComponent(stored.name)}`);

    // In a run they go to the workspace root, where git ignores them, also from a subfolder (VM-3018).
    const session = await mkdtemp(join(tmpdir(), 'vibem-task-files-'));
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(join(session, 'ws', 'packages', 'web'));
    try {
      await mkdir(join(session, 'meta'));
      await writeFile(join(session, 'meta', 'clone-plan.json'), JSON.stringify({ branch: 'vibem/run-1', repos: [] }));
      const sub = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
      expect(await main(['task', 'files', act.key], sub)).toBe(0);
      const target = join(session, 'ws', 'attachments', `task-${act.key}`);
      expect([...sub.bytes.keys()].map((k) => dirname(k))).toEqual([target, target]);
      expect(sub.stdout[0]).toContain(`saved ${target}/`);
    } finally {
      cwd.mockRestore();
      await rm(session, { recursive: true, force: true });
    }

    // A task without files says so; --dir picks the target.
    const empty = m.db.repos.tasks.create({ project_id: project.id, title: 'Empty' } as never);
    const none = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
    expect(await main(['task', 'files', empty.key], none)).toBe(0);
    expect(none.stdout).toEqual([`no files attached to ${empty.key}`]);
    const dir = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
    expect(await main(['task', 'files', task.key, '--dir', 'out/'], dir)).toBe(0);
    expect([...dir.bytes.keys()].filter((k) => k.startsWith('out/'))).toHaveLength(2);
  });
});
