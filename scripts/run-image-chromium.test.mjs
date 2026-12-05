// images/vibemachine-run/chromium (VM-478): the wrapper the browser MCPs launch keeps the entrypoint's nss_wrapper
// preload away from Chromium (the full build hung at launch with it) and switches core dumps off. A fake `chromium`
// on PATH prints what it got. The wrapper runs with a PATH of only the fake's dir and a dir of links to the few
// tools it needs (VM-800): a system chromium (GitHub's Ubuntu runners ship /usr/bin/chromium) must never be found.
import { spawnSync } from 'node:child_process';
import { accessSync, chmodSync, constants, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const WRAPPER = resolve(dirname(fileURLToPath(import.meta.url)), '../images/vibemachine-run/chromium');

const TOOLS = ['tr', 'readlink', 'printf'];

/** The first executable `name` on the test process's PATH. */
function which(name) {
  for (const d of (process.env.PATH ?? '').split(delimiter)) {
    if (!d) continue;
    try {
      accessSync(join(d, name), constants.X_OK);
      return join(d, name);
    } catch {
      // not here
    }
  }
  throw new Error(`${name} not found on PATH`);
}

const FAKE_CHROMIUM = `#!/bin/sh
echo "preload=\${LD_PRELOAD-<unset>}"
echo "passwd=\${NSS_WRAPPER_PASSWD-<unset>} group=\${NSS_WRAPPER_GROUP-<unset>}"
echo "core=$(ulimit -c)"
echo "args=$*"
`;

describe('run image chromium wrapper (VM-478)', () => {
  let dir;
  let bin;
  let tools;

  const run = (env) =>
    spawnSync('/bin/sh', [WRAPPER, '--headless', '--dump-dom', 'data:text/html,a b'], {
      encoding: 'utf8',
      env: { PATH: `${bin}:${tools}`, HOME: dir, ...env },
      timeout: 10_000,
    });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-chromium-'));
    bin = join(dir, 'bin');
    mkdirSync(bin);
    tools = join(dir, 'tools');
    mkdirSync(tools);
    for (const t of TOOLS) symlinkSync(which(t), join(tools, t));
    writeFileSync(join(bin, 'chromium'), FAKE_CHROMIUM);
    chmodSync(join(bin, 'chromium'), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('drops the nss_wrapper preload and its files, keeps the arguments, no core dumps', () => {
    const r = run({
      LD_PRELOAD: '/usr/lib/x86_64-linux-gnu/libnss_wrapper.so',
      NSS_WRAPPER_PASSWD: '/tmp/vibem-nss.x/passwd',
      NSS_WRAPPER_GROUP: '/tmp/vibem-nss.x/group',
    });
    expect(r.status).toBe(0);
    expect(r.stdout.split('\n')).toEqual([
      'preload=<unset>',
      'passwd=<unset> group=<unset>',
      'core=0',
      'args=--headless --dump-dom data:text/html,a b',
      '',
    ]);
  });

  it('keeps other preloaded libraries (colon or space separated)', () => {
    const r = run({ LD_PRELOAD: '/opt/a.so:/usr/lib/aarch64-linux-gnu/libnss_wrapper.so /opt/b.so' });
    expect(r.stdout).toContain('preload=/opt/a.so:/opt/b.so\n');
  });

  it('leaves a session without a preload alone', () => {
    expect(run({}).stdout).toContain('preload=<unset>\n');
  });

  it('fails with a hint when the playwright tool is not on PATH', () => {
    rmSync(join(bin, 'chromium'));
    const r = run({});
    expect(r.signal).toBeNull();
    expect(r.status).toBe(127);
    expect(r.stderr).toContain('tools.require');
  });
});
