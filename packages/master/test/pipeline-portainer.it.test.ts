/**
 * Pipeline portainer steps against a real Portainer CE (task VM-850). Needs a run's test machine (SPEC §17.43;
 * `VIBEM_IT_TEST_MACHINE=<id>`, see scripts/portainer-it.sh): inside it Portainer listens on 127.0.0.1:9000 with the
 * machine's Docker engine as environment `local` and an API token in /root/vibem-portainer-token. The test machine is
 * not reachable from a run's network, so the "node" of this test is the test machine itself: the fake node's
 * `script.run` executes the command the real portainer target built there (`vibem test-machine exec`, in a work dir
 * standing in for the checkout) with the session env the real node would deliver. Everything else is real: the
 * AutomationScripts dispatch, the node and portainer targets, curl/jq and Portainer's stacks API with compose.
 * Scenario: a run creates the stack and its rollback removes it; deploy v1; a run deploys v2, then a broken v3 fails,
 * and the rollback step puts v1 back (stack file and the running container).
 */
import { execFile } from 'node:child_process';
import type { Node, PipelineStep } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AutomationScripts } from '../src/automations/scripts.js';
import type { MasterDatabase } from '../src/db/index.js';
import { NodeTarget } from '../src/pipelines/targets/node.js';
import { PortainerTarget } from '../src/pipelines/targets/portainer.js';
import { exportPreamble, shellQuote } from '../src/pipelines/targets/shell.js';
import { memoryDb } from './db.js';
import { stepContext } from './pipeline-step-context.js';

const machine = process.env.VIBEM_IT_TEST_MACHINE;
const WORK = '/root/vibem-pt-work';
const STACK = 'vibem-pt-shop';

/** Runs a script as root in the test machine: exit code and output (the CLI's own `vibem:` lines dropped). */
function inMachine(script: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      'vibem',
      ['test-machine', 'exec', machine!],
      { maxBuffer: 16 * 1024 * 1024, timeout: 300_000 },
      (err, stdout, stderr) => {
        // The CLI's own lines (the echoed script, the header, the exit) are `vibem: ` lines on stderr.
        const own = stderr
          .split('\n')
          .filter((l) => !l.startsWith('vibem: '))
          .join('\n');
        const out = `${stdout}${own}`;
        resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out });
      },
    );
    child.stdin!.end(script);
  });
}

const compose = (version: string, image = 'busybox:stable') =>
  `services:\n  web:\n    image: ${image}\n    command: sleep 3600\n    mem_limit: 32m\n    labels:\n      vibem.version: ${version}\n`;

let db: MasterDatabase;
let target: PortainerTarget;
let projectId: string;
const secrets: Record<string, string> = {};

async function stackFile(): Promise<string | null> {
  const r = await inMachine(
    `H="X-API-Key: $(cat /root/vibem-portainer-token)"; P=http://127.0.0.1:9000/api
id="$(curl -sf -H "$H" $P/stacks | jq -r '[.[] | select(.Name == "${STACK}")][0].Id // empty')"
[ -n "$id" ] && curl -sf -H "$H" "$P/stacks/$id/file" | jq -j .StackFileContent || echo NONE`,
  );
  expect(r.code, r.out).toBe(0);
  return r.out.trim() === 'NONE' ? null : r.out;
}
const runningVersion = async () =>
  (
    await inMachine(
      `docker ps --filter label=com.docker.compose.project=${STACK} --format '{{.Label "vibem.version"}}'`,
    )
  ).out.trim();

describe.skipIf(!machine)('pipeline portainer steps against Portainer CE (VM-850)', () => {
  beforeAll(async () => {
    db = memoryDb();
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    projectId = project.id;
    db.repos.repos.create({
      provider_access: true,
      project_id: project.id,
      name: 'app',
      role: 'workspace',
      remote: 'http://git:3000/vibem/shop-app.git',
    } as never);
    const token = await inMachine('cat /root/vibem-portainer-token');
    expect(token.code, token.out).toBe(0);
    secrets.PORTAINER_TOKEN = token.out.trim(); // secret-scan: allow (read at runtime from the throwaway Portainer)

    const scripts: AutomationScripts = new AutomationScripts({
      repos: db.repos,
      nodes: {
        connectedNodes: () => [{ id: 'TM', name: 'test-machine', status: 'ready' } as Node],
        protocolOf: () => 40,
        runScript: async (_nodeId, script) => {
          // What the real node does: the session env as the process env (exported), then `sh -c <command>` in the
          // checkout (here the work dir with the compose file).
          const env = scripts.sessionEnv(script.id);
          const started = Date.now();
          const r = await inMachine(`${exportPreamble(env)}cd ${WORK} && sh -c ${shellQuote(script.command)} 2>&1`);
          return {
            exit_code: r.code,
            output: r.out,
            truncated: false,
            timed_out: false,
            oom: false,
            duration_ms: Date.now() - started,
          };
        },
      },
    });
    target = new PortainerTarget({
      node: new NodeTarget({ scripts }),
      integration: () => ({
        provider: 'portainer',
        url: 'http://127.0.0.1:9000',
        secret: 'PORTAINER_TOKEN',
        enabled: true,
      }),
    });
  }, 300_000);
  afterAll(async () => {
    db?.close();
    if (machine)
      await inMachine(`docker rm -f $(docker ps -aq --filter name=${STACK}) >/dev/null 2>&1; rm -rf ${WORK}; true`);
  });

  const run = async (file: string, runId: string, phase: 'main' | 'rollback' = 'main') => {
    const w = await inMachine(`mkdir -p ${WORK} && printf '%s' ${shellQuote(file)} > ${WORK}/docker-compose.yml`);
    expect(w.code, w.out).toBe(0);
    const ctx = {
      ...stepContext(
        {
          name: phase === 'main' ? 'deploy' : 'restore',
          target: { portainer: { integration: 'portainer', endpoint: 'local', stack: STACK } },
        } as PipelineStep,
        { secrets, run: { id: runId, project_id: projectId } },
      ),
      phase,
    };
    const res = await target.run(ctx);
    return { ...res, log: ctx.logged() };
  };

  it('a run that created the stack removes it on rollback', async () => {
    const id = '01JRUNA0000000000000000000';
    const created = await run(compose('v1'), id);
    expect(created.exit_code, created.log).toBe(0);
    expect(created.log).toMatch(/created stack vibem-pt-shop \(id \d+\) on environment \d+/);
    expect(created.log).not.toContain(secrets.PORTAINER_TOKEN);
    expect(await stackFile()).toBe(compose('v1'));
    expect(await runningVersion()).toBe('v1');
    const back = await run(compose('v1'), id, 'rollback');
    expect(back.exit_code, back.log).toBe(0);
    expect(back.log).toContain('which this run created');
    expect(await stackFile()).toBeNull();
    await target.cleanup(id);
  }, 300_000);

  it('deploys, and the rollback after a failed deploy puts the previous version back', async () => {
    const first = await run(compose('v1'), '01JRUNB0000000000000000000');
    expect(first.exit_code, first.log).toBe(0);
    await target.cleanup('01JRUNB0000000000000000000');

    const id = '01JRUNC0000000000000000000';
    const v2 = await run(compose('v2'), id);
    expect(v2.exit_code, v2.log).toBe(0);
    expect(v2.log).toMatch(/updated stack vibem-pt-shop/);
    expect(await runningVersion()).toBe('v2');
    const broken = await run(compose('v3', 'vibem-missing.invalid/none:0'), id);
    expect(broken.exit_code, broken.log).not.toBe(0);
    expect(broken.log).toMatch(/PUT \/stacks\/\d+\?endpointId=\d+: HTTP [45]\d\d/);

    const back = await run(compose('v3'), id, 'rollback');
    expect(back.exit_code, back.log).toBe(0);
    expect(back.log).toContain('rolling back stack vibem-pt-shop to the version before this run');
    expect(await stackFile()).toBe(compose('v1'));
    expect(await runningVersion()).toBe('v1');
    await target.cleanup(id);
  }, 600_000);
});
