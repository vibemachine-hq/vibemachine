// CLI automation commands (task 159): add/ls/show/set/log/rm against a test master.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[], env: Record<string, string> = {}) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, ...env } });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

describe('vibem automation', () => {
  it('add, ls, show, set, log, rm', async () => {
    m.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const add = await vibem([
      'automation',
      'add',
      'follow up',
      '--project',
      'shop',
      '--on',
      'task.updated',
      '--if',
      'data.to=done|review',
      '--do',
      'create_task',
      '--title',
      'Check {{data.task.key}}',
      '--priority',
      '1',
    ]);
    expect(add.code, add.err.join('\n')).toBe(0);
    const id = /^added (\S+)/.exec(add.out[0]!)![1]!;
    const rule = m.db.repos.automations.get(id)!;
    expect(rule.when).toEqual({ events: ['task.updated'], if: { 'data.to': ['done', 'review'] } });
    expect(rule.then).toEqual({ kind: 'create_task', title: 'Check {{data.task.key}}', priority: 1 });
    const ls = await vibem(['automation', 'ls']);
    expect(ls.out).toEqual([
      `${id}  follow up  shop  task.updated if data.to=done|review → create task "Check {{data.task.key}}"`,
    ]);
    const show = await vibem(['automation', 'show', id]);
    expect(show.out.join('\n')).toMatch(/max per hour:\s+20/);
    const global = await vibem([
      'automation',
      'add',
      'ci',
      '--on',
      'run.ended',
      '--do',
      'webhook',
      '--url',
      'https://ci.lan/h',
    ]);
    expect(global.code, global.err.join('\n')).toBe(0);
    expect((await vibem(['automation', 'ls'])).out[1]).toContain('  global  run.ended → webhook https://ci.lan/h');
    // A script action (task 356).
    const script = await vibem([
      'automation',
      'add',
      'deploy',
      '--project',
      'shop',
      '--on',
      'run.ended',
      '--if',
      'data.run.mode=dev',
      '--do',
      'script',
      '--command',
      'scripts/deploy.sh',
      '--timeout',
      '20',
      '--memory',
      '2048',
    ]);
    expect(script.code, script.err.join('\n')).toBe(0);
    const scriptRule = m.db.repos.automations.list().find((a) => a.name === 'deploy')!;
    expect(scriptRule.then).toEqual({
      kind: 'script',
      command: 'scripts/deploy.sh',
      timeout_minutes: 20,
      memory_mb: 2048,
    });
    expect((await vibem(['automation', 'show', scriptRule.id])).out.join('\n')).toContain('script `scripts/deploy.sh`');
    expect((await vibem(['automation', 'add', 'x', '--on', 'run.ended', '--do', 'script'])).code).toBe(2);
    await vibem(['automation', 'rm', scriptRule.id]);
    const set = await vibem(['automation', 'set', id, '--disable', '--do', 'start_run', '--mode', 'test']);
    expect(set.out).toEqual(['follow up: version 2 (disabled)']);
    expect(m.db.repos.automations.get(id)!.then).toEqual({ kind: 'start_run', mode: 'test' });
    expect((await vibem(['automation', 'log', id])).out).toEqual([]);
    // Usage errors.
    expect((await vibem(['automation', 'add', 'x', '--do', 'inbox', '--title', 'x'])).code).toBe(2);
    expect((await vibem(['automation', 'add', 'x', '--on', 'run.ended', '--do', 'shell'])).code).toBe(2);
    expect((await vibem(['automation', 'set', id, '--if', 'data.to=done'])).code).toBe(2);
    expect((await vibem(['automation', 'rm', id])).out).toEqual([`removed ${id}`]);
    expect((await vibem(['automation', 'show', id])).code).toBe(1);
  });

  it('add --template deploy-dev deploys an environment after every merge (VM-27)', async () => {
    const project = m.db.repos.projects.create({ slug: 'tpl', name: 'Tpl' });
    const env = { VIBEM_PROJECT: 'tpl' };
    const noEnv = await vibem(['automation', 'add', '--template', 'deploy-dev'], env);
    expect(noEnv.code).not.toBe(0);
    expect(noEnv.err.join('\n')).toMatch(/dev/);
    m.db.repos.environments.create({ project_id: project.id, name: 'dev', deploy: { kind: 'script', command: 'x' } });
    const add = await vibem(['automation', 'add', '--template', 'deploy-dev'], env);
    expect(add.code, add.err.join('\n')).toBe(0);
    expect(add.out[0]).toMatch(/added \S+ {2}deploy dev after merges {2}\(run\.integrated → deploy to dev\)/);
    m.db.repos.environments.create({ project_id: project.id, name: 'qa', deploy: { kind: 'script', command: 'x' } });
    const named = await vibem(['automation', 'add', 'qa on merge', '--template', 'deploy-dev', '--env', 'qa'], env);
    expect(named.out[0]).toMatch(/qa on merge {2}\(run\.integrated → deploy to qa\)/);
    expect((await vibem(['automation', 'add', '--template', 'nope'], env)).code).toBe(2);
    expect((await vibem(['automation', 'add', '--template', 'deploy-dev', '--on', 'x'], env)).code).toBe(2);
    expect((await vibem(['automation', 'add'], env)).code).toBe(2);
  });
});
