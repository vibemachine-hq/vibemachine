/**
 * The ssh pipeline target (task VM-848) without a server: a fake `ssh` binary records its arguments and runs the
 * script it gets on stdin with `sh` here (as the remote `sh -c 'eval "$(cat)"'` would), and a fake key scan offers
 * host keys. The real sshd run is packages/master/test/pipeline-ssh.it.test.ts (scripts/ssh-it.sh).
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
import { chooseHostKey, SshTarget, type SshHostKeyPins } from './ssh.js';

const sshKey = (type: 'ssh-ed25519' | 'ssh-rsa') => {
  const blob = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  return `${type} ${blob}`;
};
const fp = (line: string) => keyFingerprint(line.split(' ')[1]!);

let dir: string;
let fakeSsh: string;
let argsFile: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-ssh-target-'));
  argsFile = join(dir, 'args');
  fakeSsh = join(dir, 'ssh');
  // Records its argv, copies the known_hosts and key it was given, then runs stdin like the remote side.
  writeFileSync(
    fakeSsh,
    `#!/bin/sh
printf '%s\\n' "$@" > ${shellQuote(argsFile)}
for a in "$@"; do case "$a" in UserKnownHostsFile=*) cp "\${a#UserKnownHostsFile=}" ${shellQuote(join(dir, 'kh'))};; esac; done
[ -n "$SSH_ASKPASS" ] && "$SSH_ASKPASS" > ${shellQuote(join(dir, 'pw'))}
case "$*" in *fail-auth*) echo "user@fail-auth: Permission denied (publickey)." >&2; exit 255;; esac
exec sh -c 'eval "$(cat)"'
`,
  );
  chmodSync(fakeSsh, 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function pins(initial: Record<string, string> = {}): SshHostKeyPins & { saved: Record<string, string> } {
  const saved = { ...initial };
  return {
    saved,
    get: (_id, host, port) => saved[`${host}:${port}`] ?? null,
    pin: (_id, host, port, f) => {
      saved[`${host}:${port}`] = f;
    },
  };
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
      secrets: { DEPLOY_KEY: '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----' },
    });
    const res = await target(p).run(ctx);
    expect(res).toEqual({ exit_code: 3, output: 'version=7\n' });
    expect(ctx.logged()).toContain(`token=${secret}`);
    expect(ctx.logged()).toContain(`pinned the host key of 192.0.2.10 on first use: ${fp(offered[0]!)}`);
    expect(p.saved['192.0.2.10:22']).toBe(fp(offered[0]!));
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
    const p = pins({ '192.0.2.10:2222': fp(sshKey('ssh-ed25519')) });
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

  it('abort kills ssh; validate refuses via_node and integrations; the dry-run pins or compares', async () => {
    const ctx = stepContext(step({}, 'sleep 30'), { secrets: { DEPLOY_KEY: 'k' } });
    const running = target(pins()).run(ctx);
    setTimeout(() => ctx.abort('timeout'), 200);
    await expect(running).rejects.toThrow('aborted');

    const t = target(pins());
    expect(t.validate(step({ via_node: 'pi' }))).toEqual([
      'via_node: connections from a node are not supported yet (VM-1151); leave it out',
    ]);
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
