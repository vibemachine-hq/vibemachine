// The pipeline-planning skill as a scenario (SPEC §17.45, task VM-992): a project controller turns the owner's
// description into the skill's draft and follows the skill's steps with the CLI — read what exists, add the draft
// disabled, dry-run it, fix what the dry-run flags and test again, enable it after the owner's OK and start a first
// manual run — against a test master whose
// targets are fakes (commands run with `sh -c` in a temp dir; the ssh dry-run pins a fake host key).
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PipelineTargetRunner } from '../../master/src/pipelines/targets.js';
import { BUILTIN_SKILLS } from '../../master/src/skills/builtin.js';
import { shellTarget, type ShellTarget } from '../../master/test/pipeline-targets.js';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

const SKILL = BUILTIN_SKILLS.find((s) => s.name === 'pipeline-planning')!.content;

let m: TestMaster;
let dir: string;
let shell: ShellTarget;
const http: string[] = [];
let ctl: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-cli-pipeline-planning-'));
  // The repo's scripts the draft's command steps call.
  for (const [file, body] of [
    ['update.sh', 'test -n "$DEPLOY_KEY" && echo "updated $APP_URL"'],
    ['rollback.sh', 'echo rolled back'],
  ] as const) {
    writeFileSync(join(dir, file), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, file), 0o755);
  }
  shell = shellTarget(dir);
  const ssh: PipelineTargetRunner = {
    run: (ctx) => shell.run(ctx),
    dryRun: (step) =>
      Promise.resolve([
        { check: 'host key', status: 'ok', detail: `${String(step.target.ssh?.host)} pinned SHA256:fake-test-key` },
      ]),
  };
  const httpTarget: PipelineTargetRunner = {
    run(ctx) {
      http.push(String(ctx.step.target.http?.url));
      return Promise.resolve({ exit_code: 0, output: 'status=200\n' });
    },
  };
  m = await startTestMaster({ pipelineTargets: { node: shell, ssh, http: httpTarget } });
  const shop = m.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  m.db.repos.repos.create({ project_id: shop.id, name: 'web', role: 'code', remote: 'http://git/web.git' } as never);
  ctl = m.tokens.create({ scope: `controller:${shop.id}` }).secret;
});
afterAll(async () => {
  await m.close();
  rmSync(dir, { recursive: true, force: true });
});

async function vibem(argv: string[], opts: { token?: string; stdin?: string; files?: Record<string, string> } = {}) {
  const io = fakeIO({
    env: { VIBEM_API: m.url, VIBEM_TOKEN: opts.token ?? ctl },
    ...(opts.stdin ? { stdin: opts.stdin } : {}),
  });
  io.sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.min(ms, 50)));
  for (const [path, content] of Object.entries(opts.files ?? {})) io.files.set(path, { content, mode: undefined });
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
}

describe('pipeline-planning skill (VM-992)', () => {
  it('walks the steps: gather, draft, dry-run, show the plan, create on OK, first manual run', () => {
    for (const step of ['Read what exists', 'Ask only what is missing', 'Draft the YAML', 'Dry-run', 'Show the plan']) {
      expect(SKILL).toMatch(new RegExp(`^## \\d\\. ${step}`, 'm'));
    }
    expect(SKILL).toMatch(/^## 6\. Offer a first manual run/m);
    // Scripts first, approval off unless asked, credentials by name through the secret window.
    expect(SKILL).toMatch(/command steps \(`run:`\) by default/);
    expect(SKILL).toMatch(/Never ask about approval: off by default/);
    expect(SKILL).toContain(`vibem chat request secret '{"name":"<NAME>","type":"ssh_private_key",`);
    expect(SKILL).toMatch(/Credentials\*\* only through the secret window/);
    expect(SKILL).toMatch(/target `pipeline`/);
    const plan = /^## 5\.[\s\S]*?^## 6\./m.exec(SKILL)![0].replace(/\s+/g, ' ');
    for (const part of ['each step with its target and command', 'the trigger', 'approval']) {
      expect(plan).toContain(part);
    }
  });

  it("drafts, dry-runs and creates a pipeline from the owner's description", async () => {
    // Owner: "After every merge into web, build it, run ./update.sh as deploy on 192.0.2.10 and check the health URL."
    // The deploy key arrives through the secret window (the owner stores it; the controller gets its name).
    const key = await vibem(['secret', 'set', 'WEB_DEPLOY_KEY', '--projects', 'shop'], {
      token: m.owner,
      stdin: 'not-a-real-key-0001', // secret-scan: allow (fake)
    });
    expect(key.code, key.err).toBe(0);

    // 1. Read what exists.
    expect((await vibem(['pipeline', 'ls', '-p', 'shop'])).out).toBe('');
    expect((await vibem(['repo', 'ls', '-p', 'shop'])).out).toContain('web');

    // 3. The draft: the skill's own example, which fits this description.
    const draft = /```yaml\n([\s\S]*?)```/.exec(SKILL)![1]!;
    expect(draft).toMatch(/^enabled: false/m);
    expect(draft).not.toMatch(/agent|approval: true/);

    // 4. Added disabled: it cannot run (nor fire) before the owner's OK; the dry-run says so and passes.
    const add = await vibem(['pipeline', 'add', '-f', 'p.yaml', '-p', 'shop'], { files: { 'p.yaml': draft } });
    expect(add.code, add.err).toBe(0);
    const early = await vibem(['pipeline', 'run', 'deploy-web', '-p', 'shop']);
    expect(early.code).not.toBe(0);
    expect(early.err).toMatch(/disabled/);
    // The dry-run catches what is missing: no node is connected for the build step (exit 1, a FAIL line).
    const first = await vibem(['pipeline', 'test', 'deploy-web', '-p', 'shop']);
    expect(first.code).toBe(1);
    expect(first.out).toContain('deploy-web v1: would fail');
    expect(first.out).toMatch(/FAIL node: no connected node fits/);
    // Fixed after asking the owner ("update.sh builds on the server"): set -f with the build step dropped, test again.
    const fixed = draft.replace(/^ {2}- \{name: build,.*\n/m, '');
    expect(fixed).not.toContain('name: build');
    const set = await vibem(['pipeline', 'set', 'deploy-web', '-f', 'p.yaml', '-p', 'shop'], {
      files: { 'p.yaml': fixed },
    });
    expect(set.code, set.err).toBe(0);
    const test = await vibem(['pipeline', 'test', 'deploy-web', '-p', 'shop']);
    expect(test.code, test.out + test.err).toBe(0);
    // 5. What the plan window shows: steps with targets and commands, the trigger, approval (off), warnings.
    expect(test.out).toContain('deploy-web v2: would run');
    expect(test.out).not.toContain('approval: the owner approves');
    expect(test.out).toMatch(/warn enabled: the pipeline is disabled/);
    expect(test.out).toContain('1. deploy [ssh] ssh deploy@192.0.2.10: ./update.sh');
    expect(test.out).toContain('pinned SHA256:fake-test-key');
    expect(test.out).toContain('2. check [http] GET https://app.example.com/health (expect 200)');
    expect(test.out).toMatch(/on rollback:\n\s+restore \[ssh\]/);
    const show = await vibem(['pipeline', 'show', 'deploy-web', '-p', 'shop']);
    expect(show.out).toContain('triggers: merge');
    expect(show.out).toContain('approval: no');
    expect(shell.calls).toEqual([]); // the dry-runs ran nothing
    expect(http).toEqual([]);

    // The owner's OK: the controller enables it (approval stays off).
    const on = await vibem(['pipeline', 'set', 'deploy-web', '--enable', '-p', 'shop']);
    expect(on.code, on.err).toBe(0);
    expect(on.out).toBe('deploy-web: version 3');
    const shown = JSON.parse((await vibem(['pipeline', 'show', 'deploy-web', '-p', 'shop', '--json'])).out) as object;
    expect(shown).toMatchObject({ enabled: true, approval: false, steps: [{ name: 'deploy' }, { name: 'check' }] });

    // 6. The first manual run, then its logs.
    const run = await vibem(['pipeline', 'run', 'deploy-web', '-p', 'shop', '--wait']);
    expect(run.code, run.out + run.err).toBe(0);
    expect(run.out).toMatch(/1\. deploy \[ssh\] succeeded exit 0/);
    expect(run.out).toMatch(/2\. check \[http\] succeeded exit 0/);
    expect(shell.calls.map((c) => c.step)).toEqual(['deploy']);
    expect(shell.calls[0]!.env.DEPLOY_KEY).toBe('not-a-real-key-0001'); // secret-scan: allow (fake)
    expect(http).toEqual(['https://app.example.com/health']);
    const runId = /^\S+ (\S+)/.exec(run.err)![1]!;
    const logs = await vibem(['pipeline', 'logs', runId]);
    expect(logs.code, logs.err).toBe(0);
    expect(logs.out).toContain('updated https://app.example.com');
    expect(logs.out).not.toContain('not-a-real-key-0001');
  });
});
