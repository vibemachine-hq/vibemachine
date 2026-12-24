/**
 * The ssh pipeline target (task VM-848) without a server: a fake `ssh` binary records its arguments and runs the
 * script it gets on stdin with `sh` here (as the remote `sh -c 'eval "$(cat)"'` would), and a fake key scan offers
 * host keys. The real sshd run is packages/master/test/pipeline-ssh.it.test.ts (scripts/ssh-it.sh).
 *
 * VM-1203: a fake sshd with PerSourcePenalties: after a connection without login (a key scan) it refuses every
 * connection for a window ("kex_exchange_identification: Connection closed by remote host"), and the fake ssh checks
 * the host key like ssh against what the server offers.
 */
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PipelineStep } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stepContext } from '../../../test/pipeline-step-context.js';
import { keyFingerprint } from '../../git/ssh.js';
import { exportPreamble, MarkerSplitter, shellQuote, wrapCommand } from './shell.js';
import { HostKeys } from './host-keys.js';
import { chooseHostKey, SshTarget, type HostKeyPin, type SshHostKeyPins } from './ssh.js';

const sshKey = (type: 'ssh-ed25519' | 'ssh-rsa' | 'ecdsa-sha2-nistp256') => {
  const blob = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  return `${type} ${blob}`;
};
const fp = (line: string) => keyFingerprint(line.split(' ')[1]!);

let dir: string;
let fakeSsh: string;
let argsFile: string;
/** The fake sshd: when the last connection without login was (ms), how long it refuses after one, its keys. */
let noauthAt: string;
let windowFile: string;
let serverKeys: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-ssh-target-'));
  argsFile = join(dir, 'args');
  fakeSsh = join(dir, 'ssh');
  noauthAt = join(dir, 'noauth-at');
  windowFile = join(dir, 'window-ms');
  serverKeys = join(dir, 'server-keys');
  // Records its argv, copies the known_hosts and key it was given, plays sshd's penalty and host key check, then
  // runs stdin like the remote side.
  writeFileSync(
    fakeSsh,
    `#!/bin/sh
printf '%s\\n' "$@" > ${shellQuote(argsFile)}
for a in "$@"; do case "$a" in UserKnownHostsFile=*) kh="\${a#UserKnownHostsFile=}"; cp "$kh" ${shellQuote(join(dir, 'kh'))};; esac; done
if [ -f ${shellQuote(windowFile)} ] && [ -f ${shellQuote(noauthAt)} ]; then
  if [ $(( $(date +%s%3N) - $(cat ${shellQuote(noauthAt)}) )) -lt "$(cat ${shellQuote(windowFile)})" ]; then
    echo "kex_exchange_identification: Connection closed by remote host" >&2
    echo "Connection closed by 192.0.2.10 port 22" >&2
    exit 255
  fi
fi
if [ -f ${shellQuote(serverKeys)} ]; then
  grep -qxF "$(cut -d' ' -f2- "$kh")" ${shellQuote(serverKeys)} || { echo "Host key verification failed." >&2; exit 255; }
fi
[ -n "$SSH_ASKPASS" ] && "$SSH_ASKPASS" > ${shellQuote(join(dir, 'pw'))}
case "$*" in *fail-auth*) echo "user@fail-auth: Permission denied (publickey)." >&2; exit 255;; esac
exec sh -c 'eval "$(cat)"'
`,
  );
  chmodSync(fakeSsh, 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Pins as the pipeline service keeps them: the fingerprint, and the key on steps that pin that fingerprint. */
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

/**
 * The fake sshd's key scan: one connection without login; refused inside the penalty window (when one is set). Only
 * the asked key types answer, like `ssh-keyscan -t`.
 */
function sshd(keys: string[]) {
  const state = { scans: 0, active: 0, maxActive: 0, types: [] as string[] };
  const keyscan = async (host: string, port: number, types = 'ed25519,ecdsa,rsa') => {
    state.scans++;
    state.types.push(types);
    state.active++;
    state.maxActive = Math.max(state.maxActive, state.active);
    try {
      await new Promise((r) => setTimeout(r, 5));
      if (existsSync(windowFile) && existsSync(noauthAt)) {
        if (Date.now() - Number(readFileSync(noauthAt, 'utf8')) < Number(readFileSync(windowFile, 'utf8')))
          throw new Error(`ssh-keyscan ${host}:${port} found no host keys: Connection closed by remote host`);
      }
      writeFileSync(noauthAt, String(Date.now()));
      const wanted = types.split(',');
      const got = keys.filter((k) => wanted.some((w) => k.startsWith(w === 'ecdsa' ? 'ecdsa-' : `ssh-${w}`)));
      if (!got.length) throw new Error(`ssh-keyscan ${host}:${port} found no host keys`);
      return got;
    } finally {
      state.active--;
    }
  };
  writeFileSync(serverKeys, keys.map((k) => `${k.split(' ').slice(0, 2).join(' ')}\n`).join(''));
  return { state, keyscan };
}

const step = (ssh: Record<string, unknown>, run = 'echo hi'): PipelineStep =>
  ({
    name: 'deploy',
    target: { ssh: { host: '192.0.2.10', user: 'deploy', key_secret: 'DEPLOY_KEY', ...ssh } },
    run,
  }) as PipelineStep;

describe('shell helpers', () => {
  it('quote any text, export env and split the output at the marker', async () => {
    const { execFileSync } = await import('node:child_process');
    const nasty = `it's "quoted" $HOME \`x\` \\ ; rm -rf /\nline2`;
    const script =
      exportPreamble({ A: nasty, 'BAD-NAME': 'x' }) +
      wrapCommand(`sh -c ${shellQuote('printf "%s" "$A"; echo k=v >> "$VIBEM_OUTPUT"')}`, 'MARK');
    expect(script).not.toContain('BAD-NAME');
    const out = execFileSync('sh', ['-c', script], { encoding: 'utf8' });
    const logged: string[] = [];
    const split = new MarkerSplitter('MARK', (t) => logged.push(t));
    split.write(out.slice(0, 5));
    split.write(out.slice(5));
    expect(split.end()).toBe('k=v\n');
    expect(logged.join('')).toBe(`${nasty}\n`);
    expect(split.done).toBe(true);
  });

  it('outputs end at the end marker, also a last value without a newline; later text is log (VM-2370)', async () => {
    const { execFileSync } = await import('node:child_process');
    const out = execFileSync('sh', ['-c', wrapCommand(`printf 'tag=v1' >> "$VIBEM_OUTPUT"`, 'MARK')], {
      encoding: 'utf8',
    });
    const logged: string[] = [];
    const split = new MarkerSplitter('MARK', (t) => logged.push(t));
    split.write(`${out}late text\n`);
    expect(split.end()).toBe('tag=v1');
    expect(logged.join('')).toBe('late text\n');
  });

  it('a stream without the marker is all log', () => {
    const logged: string[] = [];
    const split = new MarkerSplitter('MARK', (t) => logged.push(t));
    split.write('a\nb');
    expect(split.end()).toBe('');
    expect(logged.join('')).toBe('a\nb');
    expect(split.done).toBe(false);
  });
});

describe('chooseHostKey', () => {
  const ed = sshKey('ssh-ed25519');
  const rsa = sshKey('ssh-rsa');
  it('prefers ed25519 on first use, matches a pin among several keys, fails on a changed key', () => {
    expect(chooseHostKey('h', [rsa, ed], null)).toEqual({ key: ed, fingerprint: fp(ed), fresh: true });
    expect(chooseHostKey('h', [rsa, ed], fp(rsa))).toEqual({ key: rsa, fingerprint: fp(rsa), fresh: false });
    const other = sshKey('ssh-ed25519');
    expect(() => chooseHostKey('h', [other], fp(ed))).toThrow(
      `host key of h changed (pinned ${fp(ed)}, got ${fp(other)})`,
    );
  });
});

describe('SshTarget', () => {
  const offered = [sshKey('ssh-ed25519')];
  const target = (p: SshHostKeyPins, keys = offered) =>
    new SshTarget({ pins: p, keyscan: () => Promise.resolve(keys), sshBin: fakeSsh });

  it('runs the command with the env in an export preamble (never in argv), pins on first use, returns outputs', async () => {
    const p = pins();
    const secret = 'deploy-secret-value-42'; // secret-scan: allow (fake)
    const ctx = stepContext(step({}, 'echo "token=$TOKEN"; echo "version=7" >> "$VIBEM_OUTPUT"; exit 3'), {
      env: { TOKEN: secret, ODD: "a'b" },
      secrets: { DEPLOY_KEY: 'fake key material' },
    });
    const res = await target(p).run(ctx);
    expect(res).toEqual({ exit_code: 3, output: 'version=7\n' });
    expect(ctx.logged()).toContain(`token=${secret}`);
    expect(ctx.logged()).toContain(`pinned the host key of 192.0.2.10 on first use: ${fp(offered[0]!)}`);
    expect(p.saved['192.0.2.10:22']).toEqual({ fingerprint: fp(offered[0]!), key: offered[0] });
    const args = readFileSync(argsFile, 'utf8');
    expect(args).not.toContain(secret);
    expect(args).toContain('StrictHostKeyChecking=yes');
    expect(args).toContain('HostKeyAlgorithms=ssh-ed25519');
    expect(args).toContain('deploy@192.0.2.10');
    // known_hosts holds exactly the pinned key; the temp dir with the key is gone.
    expect(readFileSync(join(dir, 'kh'), 'utf8')).toBe(`192.0.2.10 ${offered[0]}\n`);
    const keyArg = args.split('\n')[args.split('\n').indexOf('-i') + 1]!;
    expect(existsSync(keyArg)).toBe(false);
    expect(ctx.asked).toEqual(['DEPLOY_KEY']);
  });

  it('a changed host key fails the step before ssh starts', async () => {
    const p = pins({ '192.0.2.10:2222': { fingerprint: fp(sshKey('ssh-ed25519')), key: null } });
    const ctx = stepContext(step({ port: 2222 }), { secrets: { DEPLOY_KEY: 'k' } });
    await expect(target(p).run(ctx)).rejects.toThrow(
      /^host key of 192\.0\.2\.10 changed \(pinned SHA256:.*, got SHA256:/,
    );
    expect(existsSync(argsFile)).toBe(false);
    expect(ctx.asked).toEqual([]);
    // The step's own host_key pins too.
    const own = stepContext(step({ host_key: fp(sshKey('ssh-ed25519')) }), { secrets: { DEPLOY_KEY: 'k' } });
    await expect(target(pins()).run(own)).rejects.toThrow('changed');
    expect(existsSync(argsFile)).toBe(false);
  });

  it('a password goes through askpass from a private file; ssh failures name the host and the reason', async () => {
    const ctx = stepContext(step({ key_secret: undefined, password_secret: 'PW' }), { secrets: { PW: 'pw-value-1' } });
    await expect(target(pins()).run(ctx)).resolves.toMatchObject({ exit_code: 0 });
    expect(readFileSync(join(dir, 'pw'), 'utf8')).toBe('pw-value-1');
    expect(readFileSync(argsFile, 'utf8')).toContain('PubkeyAuthentication=no');
    const failing = stepContext(step({ user: 'fail-auth' }), { secrets: { DEPLOY_KEY: 'k' } });
    await expect(target(pins()).run(failing)).rejects.toThrow(
      'ssh to 192.0.2.10 failed: user@fail-auth: Permission denied (publickey).',
    );
  });

  it('abort kills ssh; validate refuses via_node without a node transport and integrations; the dry-run pins or compares', async () => {
    const ctx = stepContext(step({}, 'sleep 30'), { secrets: { DEPLOY_KEY: 'k' } });
    const running = target(pins()).run(ctx);
    setTimeout(() => ctx.abort('timeout'), 200);
    await expect(running).rejects.toThrow('aborted');

    const t = target(pins());
    expect(t.validate(step({ via_node: 'pi' }))).toEqual(['via_node: this master has no node transport']);
    expect(t.validate(step({ integration: 'box' }))[0]).toContain('integration');

    const p = pins();
    const pipeline = { id: 'P1', project_id: null, name: 'x' };
    expect(await target(p).dryRun(step({}), pipeline)).toEqual([
      { check: 'host key', status: 'ok', detail: `pinned ${fp(offered[0]!)} of 192.0.2.10 (first use)` },
    ]);
    expect(await target(p).dryRun(step({}), pipeline)).toEqual([
      { check: 'host key', status: 'ok', detail: `192.0.2.10 offers the pinned ${fp(offered[0]!)}` },
    ]);
    const changed = await target(p, [sshKey('ssh-ed25519')]).dryRun(step({}), pipeline);
    expect(changed[0]).toMatchObject({
      status: 'error',
      detail: expect.stringContaining('host key of 192.0.2.10 changed'),
    });
  });
});

describe('dry-run login (VM-2192)', () => {
  const offered = [sshKey('ssh-ed25519')];
  const target = () => new SshTarget({ pins: pins(), keyscan: () => Promise.resolve(offered), sshBin: fakeSsh });
  const pipeline = { id: 'P1', project_id: null, name: 'x' };
  const signal = () => new AbortController().signal;

  it('logs in as the step would and runs only `true`; a refused login names the fix', async () => {
    const secrets: Record<string, string> = { DEPLOY_KEY: 'fake key material', DEPLOY_PW: 'pw-2192' }; // secret-scan: allow (fake)
    const read = (name: string) => {
      if (!(name in secrets)) throw new Error(`secret ${name} not found`);
      return secrets[name]!;
    };
    const ok = await target().dryRun(step({}), pipeline, signal(), read);
    expect(ok[1]).toEqual({ check: 'login', status: 'ok', detail: 'logged in as deploy@192.0.2.10 (key DEPLOY_KEY)' });
    const args = readFileSync(argsFile, 'utf8').trim().split('\n');
    expect(args.slice(-3)).toEqual(['--', 'deploy@192.0.2.10', 'true']);
    expect(args).toContain('BatchMode=yes');

    const pw = await target().dryRun(
      step({ key_secret: undefined, password_secret: 'DEPLOY_PW' }),
      pipeline,
      signal(),
      read,
    );
    expect(pw[1]).toMatchObject({ status: 'ok', detail: expect.stringContaining('password DEPLOY_PW') });
    expect(readFileSync(join(dir, 'pw'), 'utf8')).toBe('pw-2192');

    const refused = await target().dryRun(step({ host: 'fail-auth' }), pipeline, signal(), read);
    expect(refused[1]).toMatchObject({ check: 'login', status: 'error' });
    // One period, though ssh's own message ends with one (VM-2924).
    expect(refused[1]!.detail).toContain(
      'fail-auth refused the login of deploy with key DEPLOY_KEY: user@fail-auth: Permission denied (publickey). Fix: check the user and the secret',
    );
    expect(refused[1]!.detail).toContain('~deploy/.ssh/authorized_keys');

    const missing = await target().dryRun(step({ key_secret: 'NOPE' }), pipeline, signal(), read);
    expect(missing[1]).toEqual({ check: 'login', status: 'error', detail: 'secret NOPE not found' });
    const external = await target().dryRun(step({}), pipeline, signal(), () => null);
    expect(external[1]).toMatchObject({ status: 'warn', detail: expect.stringContaining('external ref') });
    // Without a secret reader (the old callers) only the host key is checked.
    expect(await target().dryRun(step({}), pipeline, signal())).toHaveLength(1);
  });
});

describe('PerSourcePenalties-friendly host keys (VM-1203)', () => {
  const run = (target: SshTarget, s: PipelineStep, runId = '01JRUN0000000000000000000A') => {
    const ctx = stepContext(s, { secrets: { DEPLOY_KEY: 'k' }, run: { id: runId } });
    return target.run(ctx).then((res) => ({ res, log: ctx.logged() }));
  };
  const penalty = (ms: number) => writeFileSync(windowFile, String(ms));

  it('a pin with its public key opens no key-exchange connection: every step logs in at once', async () => {
    const key = sshKey('ssh-ed25519');
    const server = sshd([key]);
    penalty(60_000);
    writeFileSync(noauthAt, '0');
    const p = pins({ '192.0.2.10:22': { fingerprint: fp(key), key } });
    const t = new SshTarget({ pins: p, keyscan: server.keyscan, sshBin: fakeSsh, retryDelaysMs: [] });
    for (const name of ['a', 'b', 'c']) {
      const { res, log } = await run(t, { ...step({}), name });
      expect(res.exit_code).toBe(0);
      expect(log).not.toContain('again');
    }
    expect(server.state.scans).toBe(0);
    expect(readFileSync(join(dir, 'kh'), 'utf8')).toBe(`192.0.2.10 ${key}\n`);
    // The step's own key works the same, without any pipeline pin.
    const own = new SshTarget({ pins: pins(), keyscan: server.keyscan, sshBin: fakeSsh, retryDelaysMs: [] });
    expect((await run(own, step({ host_key: fp(key), host_public_key: key }))).res.exit_code).toBe(0);
    expect(server.state.scans).toBe(0);
  });

  it('unpinned: one key exchange per host, the login sshd then refuses is retried with a hint, later steps reuse the key', async () => {
    const key = sshKey('ssh-ed25519');
    const server = sshd([sshKey('ssh-rsa'), key]);
    penalty(300);
    const p = pins();
    const t = new SshTarget({ pins: p, keyscan: server.keyscan, sshBin: fakeSsh, retryDelaysMs: [500, 500] });
    const first = await run(t, step({}));
    expect(first.res.exit_code).toBe(0);
    expect(first.log).toContain(`pinned the host key of 192.0.2.10 on first use: ${fp(key)}`);
    expect(first.log).toContain(
      "vibem: 192.0.2.10 closed the connection before login; sshd's PerSourcePenalties (OpenSSH >= 9.8) or MaxStartups",
    );
    expect(first.log).toContain('connecting again in 1 s');
    expect(server.state.types).toEqual(['ed25519']);
    expect(p.saved['192.0.2.10:22']).toEqual({ fingerprint: fp(key), key });
    // Later steps (and later runs) trust the recorded key: no second key exchange, no retry.
    const second = await run(t, { ...step({}), name: 'second' });
    expect(second.res.exit_code).toBe(0);
    expect(second.log).not.toContain('again');
    expect(server.state.scans).toBe(1);
  });

  it('retries run out: the error says sshd may be refusing the master (PerSourcePenalties, MaxStartups)', async () => {
    const key = sshKey('ssh-ed25519');
    sshd([key]);
    penalty(60_000);
    writeFileSync(noauthAt, String(Date.now()));
    const t = new SshTarget({
      pins: pins({ '192.0.2.10:22': { fingerprint: fp(key), key } }),
      sshBin: fakeSsh,
      retryDelaysMs: [10, 10],
    });
    const ctx = stepContext(step({}), { secrets: { DEPLOY_KEY: 'k' } });
    await expect(t.run(ctx)).rejects.toThrow(
      "ssh to 192.0.2.10 failed: Connection closed by 192.0.2.10 port 22. 192.0.2.10 closed the connection before login; sshd's PerSourcePenalties",
    );
    expect(ctx.logged().match(/connecting again/g)).toHaveLength(2);
  });

  it('a changed key fails in the login connection itself (the pinned key alone is trusted)', async () => {
    const pinned = sshKey('ssh-ed25519');
    sshd([sshKey('ssh-ed25519')]);
    const t = new SshTarget({
      pins: pins({ '192.0.2.10:22': { fingerprint: fp(pinned), key: pinned } }),
      sshBin: fakeSsh,
    });
    await expect(run(t, step({}, 'touch ran'))).rejects.toThrow(
      `host key of 192.0.2.10 changed (pinned ${fp(pinned)}): Host key verification failed; not logged in`,
    );
    // A key that does not match the step's own fingerprint is refused at save.
    expect(t.validate(step({ host_key: fp(pinned), host_public_key: sshKey('ssh-ed25519') }))[0]).toContain(
      'host_public_key: its fingerprint is',
    );
  });

  it('the dry-run scans a host once, one key type at a time, and every step pins the same key', async () => {
    const ecdsa = sshKey('ecdsa-sha2-nistp256');
    const rsa = sshKey('ssh-rsa');
    const server = sshd([rsa, ecdsa]); // no ed25519: the first type finds nothing, the second answers
    const p = pins();
    const t = new SshTarget({ pins: p, keyscan: server.keyscan, sshBin: fakeSsh });
    const pipeline = { id: 'P1', project_id: null, name: 'x' };
    // One dry-run: its steps share the request's signal (PipelineService.test).
    const signal = new AbortController().signal;
    const checks = await Promise.all(
      ['a', 'b', 'c', 'd', 'e'].map((name) => t.dryRun({ ...step({}), name }, pipeline, signal)),
    );
    expect(server.state.maxActive).toBe(1);
    expect(server.state.types).toEqual(['ed25519', 'ecdsa']);
    expect(new Set(checks.map((c) => c[0]!.status))).toEqual(new Set(['ok']));
    expect(checks.flat().every((c) => c.detail.includes(fp(ecdsa)))).toBe(true);
    expect(p.saved['192.0.2.10:22']).toEqual({ fingerprint: fp(ecdsa), key: ecdsa });
    // The next dry-run scans again (a reinstalled host shows), only the pinned key's type.
    await t.dryRun(step({}), pipeline, new AbortController().signal);
    expect(server.state.types).toEqual(['ed25519', 'ecdsa', 'ecdsa']);
  });

  it('a pinned key type that gave no answer (sshd dropped it: MaxStartups) is "could not check", not "changed" (VM-1204)', async () => {
    const ed = sshKey('ssh-ed25519');
    const ecdsa = sshKey('ecdsa-sha2-nistp256');
    // The ed25519 connection is dropped without a word; the ecdsa one answers.
    const server = sshd([ecdsa]);
    const pipeline = { id: 'P1', project_id: null, name: 'x' };
    const keyed = new SshTarget({
      pins: pins({ '192.0.2.10:22': { fingerprint: fp(ed), key: ed } }),
      keyscan: server.keyscan,
    });
    const checks = await keyed.dryRun(step({}), pipeline, new AbortController().signal);
    expect(checks).toEqual([
      {
        check: 'host key',
        status: 'warn',
        detail: `could not check the host key of 192.0.2.10: no answer for key type ed25519 (pinned ${fp(ed)}); sshd may have dropped the connection (MaxStartups, PerSourcePenalties) or no longer has that key type`,
      },
    ]);
    expect(server.state.types).toEqual(['ed25519', 'ecdsa', 'rsa']);
    // A fingerprint-only pin: the type is unknown, so any silent type makes it unchecked; a run fails without ssh.
    const fpOnly = new SshTarget({
      pins: pins({ '192.0.2.10:22': { fingerprint: fp(ed), key: null } }),
      keyscan: server.keyscan,
      sshBin: fakeSsh,
    });
    await expect(run(fpOnly, step({}))).rejects.toThrow(
      'could not check the host key of 192.0.2.10: no answer for key type ed25519, rsa',
    );
    expect(existsSync(argsFile)).toBe(false);
  });

  it('a key scan sshd closes is retried after a backoff, with the hint in the log', async () => {
    const key = sshKey('ssh-ed25519');
    let calls = 0;
    const keys = new HostKeys({
      pins: pins(),
      keyscan: () =>
        ++calls === 1
          ? Promise.reject(new Error('ssh-keyscan 192.0.2.10:22 found no host keys: Connection closed by remote host'))
          : Promise.resolve([key]),
      retryDelaysMs: [10],
    });
    const log: string[] = [];
    const got = await keys.resolve({ pipelineId: null, host: '192.0.2.10', port: 22, log: (t) => log.push(t) });
    expect(got).toMatchObject({ key, fresh: true, scanned: true });
    expect(log.join('')).toContain(
      "PerSourcePenalties (OpenSSH >= 9.8) or MaxStartups may be refusing the master's address",
    );
    expect(log.join('')).toContain('key scan again in 0 s');
    // Out of retries: the error carries the hint.
    const refused = new HostKeys({
      pins: pins(),
      keyscan: () => Promise.reject(new Error('ssh-keyscan h:22 found no host keys: Connection closed by remote host')),
      retryDelaysMs: [],
    });
    await expect(refused.resolve({ pipelineId: null, host: 'h', port: 22 })).rejects.toThrow(
      'found no host keys: Connection closed by remote host. h closed the connection before login',
    );
  });
});
