// CLI e2e (task VM-808): `--fields a,b` and `--field <name>` on show commands and `config get`, against a real test
// master — no python/jq to pick a value out of `--json`.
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

async function vibem(argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

describe('show commands: --fields and --field (task VM-808)', () => {
  it('task show: raw values, projections, nested paths and usage errors', async () => {
    expect((await vibem(['project', 'new', 'Fields Demo'])).code).toBe(0);
    const add = await vibem([
      'task',
      'add',
      'Pick fields',
      '-p',
      'fields-demo',
      '-d',
      'line one\nline "two"',
      '--label',
      'cli',
      '--json',
    ]);
    expect(add.code, add.err.join('\n')).toBe(0);
    const t = JSON.parse(add.out.join('\n')) as { key: string; id: string };

    // A string is printed bare (no quotes, newlines kept); an array as JSON; null as an empty line.
    expect((await vibem(['task', 'show', t.key, '--field', 'description'])).out).toEqual(['line one\nline "two"']);
    expect((await vibem(['task', 'show', t.key, '--field', 'status'])).out).toEqual(['ready']);
    expect((await vibem(['task', 'show', t.key, '--field', 'labels'])).out).toEqual([JSON.stringify(['cli'], null, 2)]);
    expect((await vibem(['task', 'show', t.key, '--field', 'milestone_id'])).out).toEqual(['']);
    // --field wins over --json: still the raw value.
    expect((await vibem(['task', 'show', t.key, '--field', 'key', '--json'])).out).toEqual([t.key]);

    // --fields: one line like lists, an object in this order with --json.
    const line = await vibem(['task', 'show', t.key, '--fields', 'key,status,priority']);
    expect(line.out).toEqual([`${t.key}  ready  2`]);
    const obj = await vibem(['task', 'show', t.key, '--fields', 'status, key', '--json']);
    expect(obj.out.join('\n')).toBe(JSON.stringify({ status: 'ready', key: t.key }, null, 2));

    // Unknown field: usage error (exit 2) naming the valid fields.
    const bad = await vibem(['task', 'show', t.key, '--field', 'stauts']);
    expect(bad.code).toBe(2);
    expect(bad.err.join('\n')).toMatch(/unknown field stauts \(did you mean status\?\); valid fields: .*\bstatus\b/);
    expect(bad.out).toEqual([]);
    const both = await vibem(['task', 'show', t.key, '--field', 'key', '--fields', 'key']);
    expect(both.code).toBe(2);
    expect(both.err.join('\n')).toMatch(/use one of them/);
    // Help lists the flags on every show command.
    expect((await vibem(['task', 'show', '--help'])).out.join('\n')).toMatch(/--field <name>/);
    expect((await vibem(['milestone', 'show', '--help'])).out.join('\n')).toMatch(/--fields <a,b>/);
  });

  it('run show: --field and --fields', async () => {
    const project = m.db.repos.projects.create({ slug: 'fields-runs', name: 'Fields Runs' });
    const run = m.db.repos.runs.create({
      project_id: project.id,
      mode: 'test',
      provider: 'claude',
      model: 'claude-sonnet-5-5',
      effort: 'low',
    });
    expect((await vibem(['run', 'show', run.id, '--field', 'status'])).out).toEqual(['queued']);
    expect((await vibem(['run', 'show', run.id, '--fields', 'mode,provider,model'])).out).toEqual([
      'test  claude  claude-sonnet-5-5',
    ]);
    const bad = await vibem(['run', 'show', run.id, '--fields', 'mode,nope']);
    expect(bad.code).toBe(2);
    expect(bad.err.join('\n')).toMatch(/unknown field nope( \(did you mean [^)]*\))?; valid fields: .*\bmode\b/);
  });

  it('config get: --field value / --raw print the bare value of the path; dotted --field paths', async () => {
    expect((await vibem(['project', 'new', 'Fields Config'])).code).toBe(0);
    const p = ['-p', 'fields-config'];
    // Free text with quotes: a key of the whole master (a project may not set it, VM-2840).
    const g = ['--global'];
    const set = await vibem(['config', 'set', 'controllers.danger_host_rules', 'docs/"HOST" RULES.md', ...g]);
    expect(set.code, set.err.join('\n')).toBe(0);
    expect((await vibem(['config', 'set', 'workflow.max_dev_runs', '2', ...p])).code).toBe(0);

    const raw = await vibem(['config', 'get', 'controllers.danger_host_rules', '--field', 'value', ...g]);
    expect(raw.code, raw.err.join('\n')).toBe(0);
    expect(raw.out).toEqual(['docs/"HOST" RULES.md']);
    expect((await vibem(['config', 'get', 'controllers.danger_host_rules', '--raw', ...g])).out).toEqual([
      'docs/"HOST" RULES.md',
    ]);
    expect((await vibem(['config', 'get', 'workflow.max_dev_runs', '--raw', ...p])).out).toEqual(['2']);
    // An object path: JSON.
    expect(JSON.parse((await vibem(['config', 'get', 'workflow', '--raw', ...p])).out.join('\n'))).toEqual({
      max_dev_runs: 2,
    });
    // The same through a dotted --field into the document; --fields mixes document fields and the value.
    expect((await vibem(['config', 'get', '--field', 'data.controllers.danger_host_rules', ...g])).out).toEqual([
      'docs/"HOST" RULES.md',
    ]);
    expect((await vibem(['config', 'get', 'workflow.max_dev_runs', '--fields', 'layer,value', ...p])).out).toEqual([
      'project  2',
    ]);
    // --effective: the merged value, also of a key only the defaults set.
    const eff = await vibem(['config', 'get', 'workflow.max_dev_runs', '--effective', '--raw', ...p]);
    expect(eff.out).toEqual(['2']);
    // Not set in this layer: an empty line and a note on stderr.
    const unset = await vibem(['config', 'get', 'schedule.quiet_hours', '--raw', ...p]);
    expect(unset.code).toBe(0);
    expect(unset.out).toEqual(['']);
    expect(unset.err.join('\n')).toMatch(/schedule\.quiet_hours is not set in the project layer \(--effective/);
    // Usage errors: --raw without a path, a dotted path that stops early.
    expect((await vibem(['config', 'get', '--raw', ...p])).code).toBe(2);
    const deep = await vibem(['config', 'get', '--field', 'data.workflow.nope', ...p]);
    expect(deep.code).toBe(2);
    expect(deep.err.join('\n')).toMatch(
      /unknown field data\.workflow\.nope .*valid fields: data\.workflow\.max_dev_runs/,
    );
  });
});
