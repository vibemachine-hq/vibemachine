// CLI pipeline commands (SPEC §17.45, task VM-987): add -f YAML (file and stdin), ls, show, set, test (dry-run), rm
// against a test master.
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

async function vibem(argv: string[], opts: { stdin?: string; files?: Record<string, string> } = {}) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner }, ...(opts.stdin ? { stdin: opts.stdin } : {}) });
  for (const [path, content] of Object.entries(opts.files ?? {})) io.files.set(path, { content, mode: undefined });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

const YAML = `name: smoke
description: Check the site
triggers: [{type: manual}, {type: tag, pattern: "v*"}]
vars: {SITE: https://site.example.com}
steps:
  - name: build
    target: {node: {}}
    run: make dist
  - name: ping
    target: {http: {url: "{{vars.SITE}}/health", expect_status: [200, 204]}}
`;

describe('vibem pipeline (VM-987)', () => {
  it('add -f, ls, show, set, test, rm', async () => {
    m.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const bad = await vibem(['pipeline', 'add', '-p', 'shop', '-f', 'bad.yaml'], {
      files: { 'bad.yaml': 'name: bad\nsteps: [{name: s, target: {node: {}}}]' },
    });
    expect(bad.code).not.toBe(0);
    expect(bad.err.join('\n')).toContain('a node step needs run');
    expect((await vibem(['pipeline', 'add', '-p', 'shop'])).code).toBe(2);

    const add = await vibem(['pipeline', 'add', '-p', 'shop', '-f', 'smoke.yaml'], { files: { 'smoke.yaml': YAML } });
    expect(add.code, add.err.join('\n')).toBe(0);
    expect(add.out[0]).toMatch(/^added \S+ {2}smoke {2}2 steps/);
    // A global pipeline has no repos for a node step (VM-848): its build step is an http request here.
    const globalYaml = YAML.replace(
      'target: {node: {}}\n    run: make dist',
      'target: {http: {url: "{{vars.SITE}}/build"}}',
    );
    expect(globalYaml).not.toContain('node');
    const fromStdin = await vibem(['pipeline', 'add', '--global', '--name', 'nightly', '-f', '-'], {
      stdin: globalYaml,
    });
    expect(fromStdin.code, fromStdin.err.join('\n')).toBe(0);

    const ls = await vibem(['pipeline', 'ls']);
    expect(ls.out).toHaveLength(2);
    expect((await vibem(['pipeline', 'ls', '-p', 'shop'])).out.join('\n')).toMatch(/smoke {2}2 steps {2}manual,tag/);

    const show = await vibem(['pipeline', 'show', 'smoke', '-p', 'shop']);
    expect(show.code, show.err.join('\n')).toBe(0);
    expect(show.out.join('\n')).toContain('1. build [node]: make dist');

    const set = await vibem(['pipeline', 'set', 'smoke', '-p', 'shop', '--approval', '--disable']);
    expect(set.code, set.err.join('\n')).toBe(0);
    expect(set.out[0]).toBe('smoke: version 2, disabled');
    const json = await vibem(['pipeline', 'show', 'smoke', '-p', 'shop', '--json']);
    expect(JSON.parse(json.out.join('\n'))).toMatchObject({ approval: true, enabled: false, version: 2 });

    // Dry-run: no node is connected, so the build step would fail (exit 1); the plan says why.
    const test = await vibem(['pipeline', 'test', 'smoke', '-p', 'shop']);
    expect(test.code).toBe(1);
    const text = test.out.join('\n');
    expect(text).toContain('smoke v2: would fail');
    expect(text).toContain('disabled');
    expect(text).toContain('2. ping [http] GET {{vars.SITE}}/health (expect 200/204)');

    expect((await vibem(['pipeline', 'rm', 'smoke', '-p', 'shop'])).code).toBe(0);
    expect((await vibem(['pipeline', 'show', 'smoke', '-p', 'shop'])).code).not.toBe(0);
    expect((await vibem(['pipeline', 'rm', 'nightly', '--global'])).code).toBe(0);
  });
});
