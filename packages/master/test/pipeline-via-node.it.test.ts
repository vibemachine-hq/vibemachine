/**
 * Pipeline ssh/http steps `via_node` (task VM-1151) against a real sshd, in the real run image: the node target's
 * `script.run` is played by `docker run` of `VIBEM_IT_RUN_IMAGE` (a `vibemachine-run` image: its OpenSSH and Node) on
 * the sshd's network, with the session env as the container's env (a node delivers it the same way). Run by
 * scripts/ssh-it.sh inside runs (it sets VIBEM_IT_SSH_HOST/PORT/CONTAINER/NETWORK and picks the newest local run
 * image); skipped without a network or an image.
 *
 * Covers: key scan from the "node" container and first-use pin, login with a vault key, env and outputs through the
 * remote marker, the remote exit code, a changed host key failing before login; an http request from the container to
 * this test's server (secret header, status output, 4 KiB cut).
 */
import { execFile, execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { PipelineStep, ScriptRunResult } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { keyFingerprint, publicKeyOf, sshKeyScan } from '../src/git/ssh.js';
import type { ScriptDispatch } from '../src/pipelines/node-scripts.js';
import { HttpTarget } from '../src/pipelines/targets/http.js';
import type { HostKeyPin, SshHostKeyPins } from '../src/pipelines/targets/host-keys.js';
import { NodeTarget } from '../src/pipelines/targets/node.js';
import { SshTarget } from '../src/pipelines/targets/ssh.js';
import { stepContext } from './pipeline-step-context.js';
import { freeTestPort } from './ports.js';

const host = process.env.VIBEM_IT_SSH_HOST;
const port = Number(process.env.VIBEM_IT_SSH_PORT ?? 3117);
const container = process.env.VIBEM_IT_SSH_CONTAINER ?? 'vibem-test-ssh';
const network = process.env.VIBEM_IT_SSH_NETWORK;
const image = process.env.VIBEM_IT_RUN_IMAGE;

const KEY = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const dispatched: ScriptDispatch[] = [];

/** `script.run` as a node runs it: a run-image container, the session env as env, output = stdout + stderr. */
const node = new NodeTarget({
  scripts: {
    dispatch: (_ctx, params) => {
      dispatched.push(params);
      const env = Object.entries(params.session_env ?? {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
      return new Promise((resolve) => {
        execFile(
          'docker',
          [
            'run',
            '--rm',
            '--name',
            `vibem-test-vianode-${params.id.slice(-8).toLowerCase()}`,
            '--network',
            network!,
            '--memory',
            `${params.memory_mb}m`,
            '--memory-swap',
            `${params.memory_mb}m`,
            '--pids-limit',
            '64',
            '--entrypoint',
            'sh',
            '-w',
            '/tmp',
            '-e',
            'HOME=/tmp',
            ...env,
            image!,
            '-c',
            `exec 2>&1\n${params.command}`,
          ],
          { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
          (err, stdout) => {
            const code = err ? (err as { code?: unknown }).code : 0;
            const res: ScriptRunResult = {
              exit_code: typeof code === 'number' ? code : 1,
              output: stdout,
              truncated: false,
              timed_out: false,
              oom: false,
              duration_ms: 1,
            };
            resolve({ res, node: { id: 'n1', name: params.node ?? 'any' } as never, shared: false });
          },
        );
      });
    },
  },
});

function pins(): SshHostKeyPins & { saved: Record<string, HostKeyPin> } {
  const saved: Record<string, HostKeyPin> = {};
  return {
    saved,
    get: (_id, h, p) => saved[`${h}:${p}`] ?? null,
    pin: (_id, h, p, fingerprint, key) => {
      if (!saved[`${h}:${p}`]) saved[`${h}:${p}`] = { fingerprint, key };
    },
  };
}

const sshStep = (run: string, extra: Record<string, unknown> = {}): PipelineStep =>
  ({
    name: 'remote',
    run,
    target: {
      ssh: {
        host: host!,
        port,
        user: 'git',
        key_secret: 'KEY',
        host_key: null,
        host_public_key: null,
        via_node: 'pi',
        ...extra,
      },
    },
  }) as PipelineStep;

describe.skipIf(!host || !network || !image)('pipeline ssh/http via_node in the run image (VM-1151)', () => {
  beforeAll(() => {
    execFileSync(
      'docker',
      ['exec', '-i', '-u', 'git', container, 'sh', '-c', 'cat >> /home/git/.ssh/authorized_keys'],
      { input: `${publicKeyOf(KEY, 'vibem-via-node-it').public_key}\n` },
    );
  });

  it('scans and pins from the node container, logs in with the key, env and outputs, the exit code', async () => {
    const p = pins();
    const target = new SshTarget({ pins: p, node, retryDelaysMs: [2000] });
    const ctx = stepContext(
      sshStep('echo "user=$(id -un) greeting=$GREETING"; echo "remote_host=$(hostname)" >> "$VIBEM_OUTPUT"'),
      { env: { GREETING: `it's "quoted" $HOME` }, secrets: { KEY } },
    );
    const res = await target.run(ctx);
    expect(res.exit_code, ctx.logged()).toBe(0);
    expect(ctx.logged()).toContain(`user=git greeting=it's "quoted" $HOME`);
    expect(res.output).toMatch(/^remote_host=\S+\n$/);
    const offered = await sshKeyScan(host!, port);
    expect(offered).toContain(p.saved[`${host}:${port}`]!.key);
    expect(dispatched.every((d) => d.repos?.length === 0 && d.node === 'pi')).toBe(true);

    const failing = stepContext(sshStep('echo before; exit 7'), { secrets: { KEY } });
    expect(await target.run(failing)).toEqual({ exit_code: 7 });
    expect(failing.logged()).toContain('before');
  }, 180_000);

  it('a pinned key the host does not offer fails before login', async () => {
    const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const wrong = `ssh-ed25519 ${other}`;
    const target = new SshTarget({ pins: pins(), node, retryDelaysMs: [] });
    const ctx = stepContext(
      sshStep('touch /tmp/should-not-run', { host_key: keyFingerprint(other), host_public_key: wrong }),
      { secrets: { KEY } },
    );
    expect(await target.run(ctx)).toEqual({ exit_code: 255 });
    expect(ctx.logged()).toContain(`host key of ${host} changed`);
    expect(execFileSync('docker', ['exec', container, 'sh', '-c', 'ls /tmp'], { encoding: 'utf8' })).not.toContain(
      'should-not-run',
    );
  }, 120_000);

  describe('http', () => {
    let server: Server;
    let url: string;
    const seen: { auth: string | undefined; body: string }[] = [];
    beforeAll(async () => {
      const httpPort = await freeTestPort();
      server = createServer((req, res) => {
        let body = '';
        req.on('data', (c: Buffer) => (body += c.toString()));
        req.on('end', () => {
          seen.push({ auth: req.headers.authorization, body });
          res.writeHead(202).end('y'.repeat(5000));
        });
      });
      await new Promise<void>((r) => server.listen(httpPort, '0.0.0.0', r));
      // This (run) container on the services network, where the step container reaches it.
      const containers = JSON.parse(
        execFileSync('docker', ['network', 'inspect', network!, '--format', '{{json .Containers}}'], {
          encoding: 'utf8',
        }),
      ) as Record<string, { Name: string; IPv4Address: string }>;
      const self = Object.values(containers).find((c) => c.Name.startsWith('vibem-run-'));
      if (!self) throw new Error('this run container is not on the network');
      url = `http://${self.IPv4Address.split('/')[0]}:${httpPort}/hook`;
    });
    afterAll(() => new Promise<void>((r) => server.close(() => r())));

    it('sends the request from the node container', async () => {
      const target = new HttpTarget({ node });
      const ctx = stepContext(
        {
          name: 'hook',
          target: {
            http: {
              url,
              method: 'POST',
              headers: { authorization: { secret: 'TOKEN' } },
              body: { v: '{{vars.V}}' },
              expect_status: [202],
              via_node: 'pi',
            },
          },
        } as PipelineStep,
        { env: { V: '9' }, secrets: { TOKEN: 'Bearer it-token' } },
      );
      expect(await target.run(ctx)).toEqual({ exit_code: 0, output: 'status=202\n' });
      expect(seen).toEqual([{ auth: 'Bearer it-token', body: '{"v":"9"}' }]);
      expect(ctx.logged()).toContain('HTTP 202 Accepted');
      expect(ctx.logged()).toContain('… (answer cut at 4 KiB)');
    }, 120_000);
  });
});
