/**
 * ssh and http steps `via_node` (task VM-1151) without a node: a real NodeTarget whose `script.run` (the fake
 * `dispatch`) runs the container command here with `sh`, the session env as its env and fake `ssh` / `ssh-keyscan`
 * first on PATH (the fake ssh checks the one known_hosts line against the "server's" keys, may close before login,
 * then runs stdin like the remote `sh -c 'eval "$(cat)"'`). http requests go to a real local server via `node -e`.
 */
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PipelineStep, ScriptRunResult } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stepContext } from '../../../test/pipeline-step-context.js';
import { listenServerOnTestPort } from '../../../test/ports.js';
import { keyFingerprint } from '../../git/ssh.js';
import type { ScriptDispatch } from '../node-scripts.js';
import { HttpTarget } from './http.js';
import { NodeTarget } from './node.js';
import { shellQuote } from './shell.js';
import { SshTarget, type HostKeyPin, type SshHostKeyPins } from './ssh.js';
import { answerLog, keyScanResult, viaNodeProblem } from './via-node.js';

const sshKey = (type: 'ssh-ed25519' | 'ssh-rsa') =>
  `${type} ${generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`;
const fp = (line: string) => keyFingerprint(line.split(' ')[1]!);

let dir: string;
let bin: string;
let dispatched: ScriptDispatch[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-via-node-'));
  bin = join(dir, 'bin');
  dispatched = [];
  mkdirSync(bin);
  mkdirSync(join(dir, 'home'));
  // ssh-keyscan: the server's keys of the asked type, a banner comment on stderr.
  writeFileSync(
    join(bin, 'ssh-keyscan'),
    `#!/bin/sh
while [ $# -gt 0 ]; do case "$1" in -t) t="$2"; shift 2;; -T|-p) shift 2;; --) h="$2"; break;; *) shift;; esac; done
echo "$t" >> ${shellQuote(join(dir, 'scans'))}
echo "# $h:22 SSH-2.0-OpenSSH_9.9" >&2
[ -f ${shellQuote(join(dir, 'unreachable'))} ] && { echo "connect to host $h port 22: No route to host" >&2; exit 1; }
case "$t" in ecdsa) p="^ecdsa-" ;; *) p="^ssh-$t " ;; esac
grep "$p" ${shellQuote(join(dir, 'server-keys'))} | while read -r a b; do echo "$h $a $b"; done
exit 0
`,
  );
  // ssh: argv recorded, the known_hosts line copied, closes before login while closes-left > 0, host key check.
  writeFileSync(
    join(bin, 'ssh'),
    `#!/bin/sh
printf '%s\\n' "$@" > ${shellQuote(join(dir, 'args'))}
for a in "$@"; do case "$a" in UserKnownHostsFile=*) kh="\${a#UserKnownHostsFile=}"; cp "$kh" ${shellQuote(join(dir, 'kh'))};; esac; done
prev=""; for a in "$@"; do [ "$prev" = "-i" ] && cp "$a" ${shellQuote(join(dir, 'id'))}; prev="$a"; done
c=${shellQuote(join(dir, 'closes-left'))}
if [ -f "$c" ] && [ "$(cat "$c")" -gt 0 ]; then
  echo $(( $(cat "$c") - 1 )) > "$c"
  echo "kex_exchange_identification: Connection closed by remote host" >&2; exit 255
fi
grep -qxF "$(cut -d' ' -f2- "$kh")" ${shellQuote(join(dir, 'server-keys'))} || { echo "Host key verification failed." >&2; exit 255; }
[ -n "\${SSH_ASKPASS:-}" ] && "$SSH_ASKPASS" > ${shellQuote(join(dir, 'pw'))}
exec sh -c 'eval "$(cat)"'
`,
  );
  chmodSync(join(bin, 'ssh-keyscan'), 0o755);
  chmodSync(join(bin, 'ssh'), 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** `script.run` here: the command with the session env (and the fakes first on PATH), output = stdout + stderr. */
function nodeTarget(): NodeTarget {
  return new NodeTarget({
    newId: () => '01JSCRIPT00000000000000000',
    scripts: {
      dispatch: (_ctx, params) => {
        dispatched.push(params);
        return new Promise((resolve) => {
          execFile(
            'sh',
            ['-c', `exec 2>&1\n${params.command}`],
            {
              cwd: join(dir, 'home'),
              env: { ...params.session_env, PATH: `${bin}:${process.env.PATH}`, HOME: join(dir, 'home') },
              timeout: 20_000,
            },
            (err, stdout) => {
              const code = err ? ((err as { code?: number }).code ?? 1) : 0;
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
}

function pins(initial: Record<string, HostKeyPin> = {}): SshHostKeyPins & { saved: Record<string, HostKeyPin> } {
  const saved = { ...initial };
  return {
    saved,
    get: (_id, host, port) => saved[`${host}:${port}`] ?? null,
    pin: (_id, host, port, fingerprint, key) => {
      const had = saved[`${host}:${port}`];
      if (had && had.fingerprint !== fingerprint) return;
      saved[`${host}:${port}`] = { fingerprint, key };
    },
  };
}

const sshStep = (ssh: Partial<NonNullable<PipelineStep['target']['ssh']>>, run = 'true'): PipelineStep =>
  ({
    name: 'deploy',
    run,
    target: {
      ssh: {
        host: '10.0.1.20',
        user: 'deploy',
        key_secret: 'DEPLOY_KEY',
        host_key: null,
        host_public_key: null,
        via_node: 'pi',
        ...ssh,
      },
    },
  }) as PipelineStep;

const PRIVATE_KEY = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

// A vault value the answer echoes right at the 4 KiB cut (VM-1272). secret-scan: allow
const CUT_SECRET = 'hook-secret-q7Lm2Xv9Rt4Wz8Kp'; // secret-scan: allow (fake)

describe('ssh via_node (VM-1151)', () => {
  it('scans the key from the node, pins it, logs in from there and runs the command with its env and outputs', async () => {
    const key = sshKey('ssh-ed25519');
    writeFileSync(join(dir, 'server-keys'), `${key}\n`);
    const p = pins();
    const target = new SshTarget({ pins: p, node: nodeTarget(), retryDelaysMs: [] });
    const ctx = stepContext(sshStep({}, 'echo "hello $GREETING from remote"; echo deployed=yes >> "$VIBEM_OUTPUT"'), {
      env: { GREETING: "it's me" },
      secrets: { DEPLOY_KEY: PRIVATE_KEY },
    });
    const res = await target.run(ctx);
    expect(res).toEqual({ exit_code: 0, output: 'deployed=yes\n' });
    expect(ctx.logged()).toContain("hello it's me from remote");
    expect(ctx.logged()).toContain(`pinned the host key of 10.0.1.20 on first use: ${fp(key)}`);
    expect(p.saved['10.0.1.20:22']).toEqual({ fingerprint: fp(key), key });
    // One key scan (ed25519 fits), then the login; both in scratch containers on node pi.
    expect(readFileSync(join(dir, 'scans'), 'utf8')).toBe('ed25519\n');
    expect(dispatched).toHaveLength(2);
    for (const d of dispatched) {
      expect(d).toMatchObject({ node: 'pi', repos: [], memory_mb: 256, isolated: true });
      expect(d.workspace_key).toBeUndefined();
      expect(d.checkout).toBeUndefined();
    }
    // Secrets and the step env travel as session env only, never in the command.
    const login = dispatched[1]!;
    expect(login.command).not.toContain("it's me");
    expect(login.command).not.toContain('PRIVATE KEY');
    expect(login.session_env?.GREETING).toBeUndefined();
    expect(login.session_env?.VIBEM_VIA_SSH_SCRIPT).toContain("export GREETING='it'\\''s me'");
    expect(readFileSync(join(dir, 'id'), 'utf8')).toContain('BEGIN OPENSSH PRIVATE KEY');
    expect(readFileSync(join(dir, 'kh'), 'utf8')).toBe(`10.0.1.20 ${key}\n`);
    const args = readFileSync(join(dir, 'args'), 'utf8').split('\n');
    expect(args).toContain('StrictHostKeyChecking=yes');
    expect(args).toContain('HostKeyAlgorithms=ssh-ed25519');
    expect(args).toContain('deploy@10.0.1.20');
    // The private dir is gone.
    expect(readdirSync(join(dir, 'home'))).toEqual([]);
  });

  it('a last output without a newline comes back without the end marker (VM-2370)', async () => {
    const key = sshKey('ssh-ed25519');
    writeFileSync(join(dir, 'server-keys'), `${key}\n`);
    const target = new SshTarget({ pins: pins(), node: nodeTarget(), retryDelaysMs: [] });
    const ctx = stepContext(
      sshStep({ host_key: fp(key), host_public_key: key }, `printf 'a=1\\ntag=v1' >> "$VIBEM_OUTPUT"`),
      { secrets: { DEPLOY_KEY: PRIVATE_KEY } },
    );
    expect(await target.run(ctx)).toEqual({ exit_code: 0, output: 'a=1\ntag=v1\n' });
    expect(ctx.logged()).not.toContain('__VIBEM_OUTPUT_');
  });

  it('a pin with its key needs no scan; the remote exit code is the step result', async () => {
    const key = sshKey('ssh-ed25519');
    writeFileSync(join(dir, 'server-keys'), `${key}\n`);
    const target = new SshTarget({ pins: pins(), node: nodeTarget(), retryDelaysMs: [] });
    const ctx = stepContext(sshStep({ host_key: fp(key), host_public_key: key }, 'echo failing; exit 3'), {
      secrets: { DEPLOY_KEY: PRIVATE_KEY },
    });
    expect(await target.run(ctx)).toEqual({ exit_code: 3 });
    expect(ctx.logged()).toContain('failing');
    expect(existsSync(join(dir, 'scans'))).toBe(false);
    expect(dispatched).toHaveLength(1);
  });

  it('a changed host key fails before login and says so', async () => {
    const pinned = sshKey('ssh-ed25519');
    writeFileSync(join(dir, 'server-keys'), `${sshKey('ssh-ed25519')}\n`);
    const target = new SshTarget({ pins: pins(), node: nodeTarget(), retryDelaysMs: [] });
    const ctx = stepContext(sshStep({ host_key: fp(pinned), host_public_key: pinned }, 'touch should-not-run'), {
      secrets: { DEPLOY_KEY: PRIVATE_KEY },
    });
    expect(await target.run(ctx)).toEqual({ exit_code: 255 });
    expect(ctx.logged()).toContain(`host key of 10.0.1.20 changed (pinned ${fp(pinned)})`);
    expect(existsSync(join(dir, 'home', 'should-not-run'))).toBe(false);
  });

  it('a scan from the node that finds another key than the pin fails before any login', async () => {
    const pinned = sshKey('ssh-ed25519');
    // Every key type answers (none silent), none is the pinned one.
    const ecdsa = sshKey('ssh-ed25519').replace('ssh-ed25519', 'ecdsa-sha2-nistp256');
    writeFileSync(join(dir, 'server-keys'), `${sshKey('ssh-ed25519')}\n${ecdsa}\n${sshKey('ssh-rsa')}\n`);
    const target = new SshTarget({ pins: pins(), node: nodeTarget(), retryDelaysMs: [] });
    const ctx = stepContext(sshStep({ host_key: fp(pinned) }), { secrets: { DEPLOY_KEY: PRIVATE_KEY } });
    await expect(target.run(ctx)).rejects.toThrow(/changed/);
    expect(readFileSync(join(dir, 'scans'), 'utf8')).toBe('ed25519\necdsa\nrsa\n');
    expect(existsSync(join(dir, 'args'))).toBe(false);
  });

  it('retries a connection sshd closed before login, and logs in with a password through askpass', async () => {
    const key = sshKey('ssh-ed25519');
    writeFileSync(join(dir, 'server-keys'), `${key}\n`);
    writeFileSync(join(dir, 'closes-left'), '1\n');
    const target = new SshTarget({ pins: pins(), node: nodeTarget(), retryDelaysMs: [1000] });
    const ctx = stepContext(
      sshStep({ key_secret: undefined, password_secret: 'PW', host_key: fp(key), host_public_key: key }, 'echo in'),
      { secrets: { PW: 's3cret pass' } },
    );
    expect(await target.run(ctx)).toEqual({ exit_code: 0 });
    expect(ctx.logged()).toContain('closed the connection before login');
    expect(ctx.logged()).toContain('connecting again in 1 s');
    expect(ctx.logged()).toContain('in\n');
    expect(readFileSync(join(dir, 'pw'), 'utf8')).toBe('s3cret pass');
    expect(dispatched[0]!.command).not.toContain('s3cret');
  }, 20_000);

  it('validate: a node transport and a project pipeline; the dry-run starts no container', async () => {
    const target = new SshTarget({ pins: pins(), node: nodeTarget() });
    const pipeline = { id: 'p', project_id: '01JPROJ0000000000000000000', name: 'deploy' };
    expect(target.validate(sshStep({}), pipeline)).toEqual([]);
    expect(target.validate(sshStep({}), { ...pipeline, project_id: null })).toEqual([
      'via_node: a global pipeline has no project to run the connection in; use a project pipeline',
    ]);
    const checks = await target.dryRun(sshStep({}), pipeline, new AbortController().signal);
    expect(checks).toEqual([
      {
        check: 'host key',
        status: 'ok',
        detail: '10.0.1.20 is reached from node pi: its key is pinned on first use when the step runs',
      },
    ]);
    expect(dispatched).toEqual([]);
    expect(viaNodeProblem(undefined, null, undefined)).toBeNull();
  });

  it('reads keys and the reason of an empty scan like ssh-keyscan from the master', () => {
    expect(keyScanResult('h', 22, { key_1: 'ssh-ed25519 AAAA', key_2: 'junk' })).toEqual(['ssh-ed25519 AAAA']);
    expect(() => keyScanResult('h', 22, { why: 'connect to host h port 22: No route to host' })).toThrow(
      'ssh-keyscan h:22 found no host keys: connect to host h port 22: No route to host',
    );
  });
});

describe('http via_node (VM-1151)', () => {
  let server: Server;
  let port: number;
  let seen: { method: string; url: string; auth: string | undefined; body: string }[];
  beforeEach(async () => {
    seen = [];
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body });
        if (req.url === '/big') return res.writeHead(200).end('x'.repeat(10_000));
        if (req.url === '/secret-at-cut')
          return res.writeHead(200).end(`${'x'.repeat(4090)}${CUT_SECRET}${'z'.repeat(100)}`);
        if (req.url === '/moved') return res.writeHead(302, { location: '/elsewhere' }).end();
        res.writeHead(201, { 'content-type': 'application/json' }).end('{"ok":true}');
      });
    });
    // Bound with a retry on EADDRINUSE: parallel test files share the test ports (VM-1366).
    port = await listenServerOnTestPort(server);
  });
  afterEach(() => new Promise<void>((r) => server.close(() => r())));

  const httpStep = (http: Partial<NonNullable<PipelineStep['target']['http']>>): PipelineStep =>
    ({
      name: 'hook',
      target: { http: { url: `http://127.0.0.1:${port}/hook`, via_node: 'pi', ...http } },
    }) as PipelineStep;

  it('sends the prepared request from the node: secret header, filled body, expected status, status output', async () => {
    const target = new HttpTarget({ node: nodeTarget() });
    const ctx = stepContext(
      httpStep({
        method: 'POST',
        headers: { authorization: { secret: 'TOKEN' } },
        body: { version: '{{vars.VERSION}}' },
        expect_status: [201],
      }),
      { env: { VERSION: '1.2.3' }, secrets: { TOKEN: 'Bearer t0ken' } },
    );
    expect(await target.run(ctx)).toEqual({ exit_code: 0, output: 'status=201\n' });
    expect(seen).toEqual([{ method: 'POST', url: '/hook', auth: 'Bearer t0ken', body: '{"version":"1.2.3"}' }]);
    expect(ctx.logged()).toContain(`POST http://127.0.0.1:${port}/hook from node pi`);
    expect(ctx.logged()).toContain('HTTP 201 Created');
    expect(ctx.logged()).toContain('{"ok":true}');
    expect(dispatched[0]).toMatchObject({ node: 'pi', repos: [] });
    expect(dispatched[0]!.command).not.toContain('t0ken');
  });

  it('redacts the answer on the master before its 4 KiB cut (VM-1272)', async () => {
    const target = new HttpTarget({ node: nodeTarget() });
    const ctx = stepContext(httpStep({ url: `http://127.0.0.1:${port}/secret-at-cut` }), {
      secrets: { HOOK: CUT_SECRET },
    });
    expect(await target.run(ctx)).toEqual({ exit_code: 0, output: 'status=200\n' });
    expect(ctx.logged()).toContain('HTTP 200 OK');
    expect(ctx.logged()).toContain('x'.repeat(4090));
    expect(ctx.logged()).not.toContain(CUT_SECRET.slice(0, 4));
    expect(ctx.logged()).toContain('… (answer cut at 4 KiB)');
    expect(ctx.logged()).not.toContain('vibem-answer-'); // the markers never reach the log
  });

  it('answerLog: passes output through, the answer between markers goes out once complete, in any chunking', () => {
    const marker = 'vibem-answer-0123';
    const all = `vibem: start\nHTTP 200 OK\n${marker}\nbody line\nsecret!\n${marker}\nvibem: done\n`;
    for (const size of [1, 3, 7, all.length]) {
      const out: string[] = [];
      const log = answerLog(
        (c) => out.push(c),
        marker,
        (raw) => `<${raw.replace('secret!', '[R]')}>\n`,
      );
      for (let i = 0; i < all.length; i += size) log.write(all.slice(i, i + size));
      log.end();
      expect(out.join('')).toBe('vibem: start\nHTTP 200 OK\n<body line\n[R]>\nvibem: done\n');
    }
    // A step that ends inside the answer (killed): what came is still redacted and cut, never written raw.
    const out: string[] = [];
    const log = answerLog(
      (c) => out.push(c),
      marker,
      (raw) => `<${raw.length}>`,
    );
    log.write(`HTTP 200 OK\n${marker}\nsecret!`);
    log.end();
    expect(out.join('')).toBe('HTTP 200 OK\n<7>');
  });

  it('cuts the answer at 4 KiB, does not follow redirects and fails on an unexpected status', async () => {
    const target = new HttpTarget({ node: nodeTarget() });
    const big = stepContext(httpStep({ url: `http://127.0.0.1:${port}/big` }));
    expect(await target.run(big)).toEqual({ exit_code: 0, output: 'status=200\n' });
    expect(big.logged()).toContain('… (answer cut at 4 KiB)');
    expect(big.logged()).not.toContain('x'.repeat(4097));
    const moved = stepContext(httpStep({ url: `http://127.0.0.1:${port}/moved` }));
    expect(await target.run(moved)).toEqual({ exit_code: 1, output: 'status=302\n' });
    expect(moved.logged()).toContain('HTTP 302 Found (redirect to /elsewhere not followed) — expected 200');
    expect(seen.map((s) => s.url)).toEqual(['/big', '/moved']);
  });

  it('a refused connection fails the step with why', async () => {
    const target = new HttpTarget({ node: nodeTarget() });
    // A port nobody listens on, whatever the parallel test files bind (VM-1366): held on 127.0.0.1 (so no other test
    // can take it there or on 0.0.0.0) and asked on 127.0.0.2, where nothing listens.
    const holder = createNetServer();
    const held = await listenServerOnTestPort(holder);
    try {
      const ctx = stepContext(httpStep({ url: `http://127.0.0.2:${held}/` }));
      expect(await target.run(ctx)).toEqual({ exit_code: 2 });
      expect(ctx.logged()).toContain('vibem: the request failed: ECONNREFUSED');
    } finally {
      await new Promise((r) => holder.close(r));
    }
  });
});
