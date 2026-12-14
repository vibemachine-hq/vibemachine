// vibem permissions show|set|preset|diff against a real test master (task VM-897): owner writes on both layers, the
// explain output, presets replacing a role's document, and a controller refused.
import type { PermissionsView } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
  await vibem(['project', 'new', 'Rights']);
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[], token = m.owner) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: token, VIBEM_PROJECT: 'rights' } });
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
}

describe('vibem permissions (VM-897)', () => {
  it('show, set on both layers, diff, preset and default', async () => {
    const shown = await vibem(['permissions', 'show', '--role', 'dev']);
    expect(shown.code, shown.err).toBe(0);
    expect(shown.out).toContain('permissions (project rights layer over the shipped defaults)');
    expect(shown.out).toMatch(/^ {2}tasks\.cancel {2}deny {2}default$/m);
    // Every role: one table role x capability (VM-1927).
    const table = await vibem(['permissions', 'show']);
    expect(table.code, table.err).toBe(0);
    expect(table.out).toMatch(/^capability +dev +test +ptest .* pctl +gctl$/m);
    expect(table.out).toMatch(/^tasks\.cancel +- +- +- +- +- +- +- +- +allow +allow$/m);
    expect(table.out).toContain('every value is the shipped default');

    expect((await vibem(['permissions', 'set', 'dev', 'tasks.cancel', 'allow', '--global'])).code).toBe(0);
    const set = await vibem(['permissions', 'set', 'dev', 'git.*', 'deny']);
    expect(set.code, set.err).toBe(0);
    expect(set.out).toMatch(/^dev git\.\* = deny \(project config v\d+\)$/m);
    const after = await vibem(['permissions', 'show', '--role', 'dev']);
    expect(after.out).toMatch(/^ {2}tasks\.cancel {2}allow {2}global tasks\.cancel$/m);
    expect(after.out).toMatch(/^ {2}git\.push_own {2}deny {2}project git\.\*$/m);
    const diff = await vibem(['permissions', 'diff']);
    expect(diff.out).toMatch(/^dev {2}Dev runs {2}\(5 changed\)$/m);
    expect(diff.out).toMatch(/^ {2}git\.fetch {2}allow -> deny {2}project git\.\*$/m);
    expect(diff.out).not.toContain('test  Test runs');

    // A dangerous grant warns and needs --yes (VM-900); --for lets it expire.
    const danger = await vibem(['permissions', 'set', 'chat', 'secrets.read_value', 'allow']);
    expect(danger.code).toBe(2);
    expect(danger.err).toMatch(/^warning: this grants dangerous capabilities/);
    expect(danger.err).toContain('add --yes');
    const granted = await vibem(['permissions', 'set', 'chat', 'secrets.read_value', 'allow', '--yes', '--for', '2h']);
    expect(granted.code, granted.err).toBe(0);
    expect(granted.out).toMatch(/^chat secrets\.read_value = allow until \d{4}-\d\d-\d\dT.* \(project config v\d+\)$/m);
    const timed = await vibem(['permissions', 'show', '--role', 'chat']);
    expect(timed.out).toMatch(
      /^ {2}secrets\.read_value {2}allow {2}project secrets\.read_value {2}until \S+ {2}DANGER$/m,
    );
    expect((await vibem(['permissions', 'set', 'chat', 'secrets.read_value', 'default'])).code).toBe(0);
    expect((await vibem(['permissions', 'set', 'chat', 'tasks.cancel', 'allow', '--for', 'soon'])).code).toBe(2);

    // Presets replace the role's document of the layer.
    expect((await vibem(['permissions', 'preset', 'dev', 'full'])).code).toBe(2);
    const full = await vibem(['permissions', 'preset', 'dev', 'full', '--yes']);
    expect(full.code, full.err).toBe(0);
    expect(full.err).toContain('warning: this grants dangerous');
    const json = await vibem(['permissions', 'show', '--role', 'dev', '--json']);
    const view = JSON.parse(json.out) as PermissionsView;
    expect(
      view.roles[0]!.entries.every((e) => e.value === 'allow' && (e.source === 'project') === (e.key === '*')),
    ).toBe(true);
    expect((await vibem(['permissions', 'preset', 'dev', 'no-git-push'])).code).toBe(0);
    const noPush = await vibem(['permissions', 'show', '--role', 'dev']);
    expect(noPush.out).toMatch(/^ {2}git\.push_own {2}deny {2}project git\.push_own$/m);
    expect(noPush.out).toMatch(/^ {2}git\.fetch {2}allow {2}default$/m);
    expect(noPush.out).toMatch(/^ {2}tasks\.cancel {2}allow {2}global tasks\.cancel$/m);
    expect((await vibem(['permissions', 'preset', 'dev', 'default'])).code).toBe(0);
    expect((await vibem(['permissions', 'preset', 'dev', 'default', '--global'])).code).toBe(0);
    expect((await vibem(['permissions', 'diff'])).out).toContain('every role has the shipped defaults');
  });

  it('usage errors and a controller refused', async () => {
    expect((await vibem(['permissions', 'set', 'intern', 'tasks.cancel', 'allow'])).code).toBe(2);
    const cap = await vibem(['permissions', 'set', 'dev', 'tasks.fly', 'allow']);
    expect(cap.code).toBe(2);
    expect(cap.err).toContain('unknown capability tasks.fly (tasks: read, create');
    expect((await vibem(['permissions', 'set', 'dev', 'tasks.cancel', 'maybe'])).code).toBe(2);
    expect((await vibem(['permissions', 'preset', 'dev', 'everything'])).code).toBe(2);
    const project = m.db.repos.projects.getBySlug('rights')!;
    const ctl = m.tokens.create({ scope: `controller:${project.id}` }).secret;
    const refused = await vibem(['permissions', 'set', 'project_controller', '*', 'allow', '--yes'], ctl);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('only the owner can change permissions');
    expect((await vibem(['permissions', 'show', '--role', 'project_controller'], ctl)).code).toBe(0);
  });

  it('show --run: a run’s permissions as fixed at its start (VM-900)', async () => {
    const project = m.db.repos.projects.getBySlug('rights')!;
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'research',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    const at = '2026-12-06T09:00:00.000Z';
    m.db.repos.runs.update(run.id, {
      stamps: {
        permissions: {
          role: 'research',
          at,
          global: null,
          project: { memory: { write: 'deny' } },
          until: { global: null, project: null },
        },
      },
    });
    const shown = await vibem(['permissions', 'show', '--run', run.id, '--changed']);
    expect(shown.code, shown.err).toBe(0);
    expect(shown.out).toContain(`permissions of run ${run.id} (fixed at its start, ${at})`);
    expect(shown.out).toMatch(/^ {2}memory\.write {2}allow -> deny {2}project memory\.write$/m);
  });
});
