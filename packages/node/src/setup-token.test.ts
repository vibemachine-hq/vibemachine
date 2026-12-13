import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeRuntime } from '@vibem/shared/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeDataDir } from './data-dir.js';
import { ToolManager, type ToolInstaller } from './tools.js';
import { parseSetupTokenUrl, plainLine, SETUP_TOKEN_MAX_PENDING, SetupTokenLogins } from './setup-token.js';

const LOGIN = '01JZ0000000000000000000001';
const URL =
  'https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c&response_type=code&redirect_uri=' +
  'https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Ainference&state=GFTR';
const TOKEN = `sk-ant-oat01-${'A1b2_C3d4-'.repeat(9)}xyzAA`;

/** What Claude Code 2.1.325 drew in a pty (recorded 2026-11-29; spaces are cursor moves, the URL an OSC 8 link). */
const SCREEN = [
  '\u001b7\u001b8Welcome\u001b[1Cto\u001b[1CClaude\u001b[1CCode\u001b[1Cv2.1.325\r\r',
  "Browser\u001b[1Cdidn't\u001b[1Copen?\u001b[1CUse\u001b[1Cthe\u001b[1Curl\u001b[1Cbelow\r\r",
  `\u001b]8;id=hgjocp;${URL}\u0007${URL}\u001b]8;;\u0007\r\r`,
  'Paste\u001b[1Ccode\u001b[1Chere\u001b[1Cif\u001b[1Cprompted\u001b[1C>\r\r',
  '\u001b[>0q\u001b]7501;?\u0007',
];

/** Fake npm for the first-use install (VM-1851): writes `bin/VERSION`, its smoke prints it. */
function fakeInstaller(installs: string[]): ToolInstaller {
  return {
    async install(pkg, version, dir) {
      installs.push(`${pkg}@${version}`);
      await mkdir(join(dir, 'bin'), { recursive: true });
      await writeFile(join(dir, 'bin', 'VERSION'), version);
    },
    async smoke(dir) {
      return `${await readFile(join(dir, 'bin', 'VERSION'), 'utf8')} (Claude Code)`;
    },
  };
}

let tmp: string;
let data: NodeDataDir;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-setup-token-'));
  data = new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] });
  await data.init();
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const logins = (runtime: FakeRuntime, extra: Partial<ConstructorParameters<typeof SetupTokenLogins>[0]> = {}) => {
  const logged: string[] = [];
  const l = new SetupTokenLogins({
    runtime,
    image: 'vibemachine-run:dev',
    dataDir: data,
    user: '1001:1002',
    nodeId: 'NODE1',
    log: (m) => logged.push(m),
    ...extra,
  });
  return { l, logged };
};

describe('claude setup-token relay (task 545)', () => {
  it('reads the URL out of the recorded pty screen', () => {
    expect(plainLine(SCREEN[1]!)).toBe("Browser didn't open? Use the url below");
    expect(parseSetupTokenUrl(SCREEN)).toBe(URL);
    expect(parseSetupTokenUrl(SCREEN.slice(0, 2))).toBeUndefined();
  });

  it('starts the CLI in a pty without an account, relays the URL, types the code and returns the token', async () => {
    const runtime = new FakeRuntime().script({
      output: SCREEN,
      hang: true,
      echo: (d) =>
        d === '\r'
          ? ['✓\u001b[1CLong-lived\u001b[1Ctoken\u001b[1Ccreated!\r', `${TOKEN}\r`, 'Store\u001b[1Cthis\u001b[1Ctoken']
          : [],
    });
    const { l, logged } = logins(runtime);
    const prompt = await l.start(LOGIN);
    expect(prompt.url).toBe(URL);
    expect(Date.parse(prompt.expires_at)).toBeGreaterThan(Date.now() + 14 * 60_000);
    const spec = runtime.started[0]!;
    expect(spec.argv.slice(0, 2)).toEqual(['script', '-qfec']);
    expect(spec.argv[2]).toContain('claude setup-token');
    expect(spec.env.HOME).toBe('/tmp');
    expect(spec.stdinOpen).toBe(true);
    expect(spec.user).toBe('1001:1002');
    expect(spec.labels).toMatchObject({ 'vibem.kind': 'job', 'vibem.node': 'NODE1' });
    expect(spec.limits?.memoryMb).toBe(512);
    // No account directory is mounted.
    expect((spec.mounts ?? []).some((m) => m.target === '/vibem/account')).toBe(false);

    await expect(l.code(LOGIN, '  abc#def \n')).resolves.toEqual({ token: TOKEN });
    expect(runtime.input.get('fake-1')!.data).toEqual(['abc#def', '\r']);
    expect(l.pending).toBe(0);
    expect(logged.join('\n')).not.toContain('sk-ant');
    // The login is over: a second code is refused.
    await expect(l.code(LOGIN, 'x#y')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('a refused code is bad_code with the CLI message (never the token); the login ends', async () => {
    const runtime = new FakeRuntime().script({
      output: SCREEN,
      hang: true,
      echo: (d) => (d === '\r' ? ['OAuth\u001b[1Cerror:\u001b[1CInvalid\u001b[1Ccode'] : []),
    });
    const { l } = logins(runtime, { codeTimeoutMs: 300 });
    await l.start(LOGIN);
    await expect(l.code(LOGIN, 'wrong')).rejects.toMatchObject({
      code: 'bad_code',
      message: expect.stringContaining('OAuth error: Invalid code'),
    });
    expect(l.pending).toBe(0);
  });

  it('no URL: failed when the CLI exits, no_prompt on timeout; cancel and the pending cap', async () => {
    const runtime = new FakeRuntime()
      .script({ output: ['error: unknown command setup-token'], exitCode: 1 })
      .script({ output: [], hang: true });
    const { l } = logins(runtime, { promptTimeoutMs: 100 });
    await expect(l.start(LOGIN)).rejects.toMatchObject({
      code: 'failed',
      message: expect.stringContaining('unknown command'),
    });
    await expect(l.start(LOGIN)).rejects.toMatchObject({ code: 'no_prompt' });
    expect(l.pending).toBe(0);

    const many = new FakeRuntime();
    for (let i = 0; i <= SETUP_TOKEN_MAX_PENDING; i++) many.script({ output: SCREEN, hang: true });
    const { l: l2 } = logins(many);
    const ids = Array.from({ length: SETUP_TOKEN_MAX_PENDING }, (_, i) => `01JZ00000000000000000000${10 + i}`);
    for (const id of ids) await l2.start(id);
    await expect(l2.start('01JZ0000000000000000000099')).rejects.toMatchObject({ code: 'busy' });
    expect(await l2.cancel(ids[0]!)).toBe(true);
    expect(await l2.cancel(ids[0]!)).toBe(false);
    await expect(l2.code(ids[0]!, 'a#b')).rejects.toMatchObject({ code: 'not_found' });
    await l2.close();
    expect(l2.pending).toBe(0);
  });

  it("a CLI that is not there fails without the entrypoint's pids/OOM marker lines (VM-1853)", async () => {
    const runtime = new FakeRuntime().script({
      output: ['sh: 1: exec: claude: not found', 'vibem: pids: peak=3 limit=256 refused=0', 'vibem: oom-kill: none'],
      exitCode: 127,
    });
    const { l } = logins(runtime);
    const err = (await l.start(LOGIN).catch((e: unknown) => e)) as Error & { code: string };
    expect(err.code).toBe('failed');
    expect(err.message).toBe('claude setup-token ended without a sign-in URL: sh: 1: exec: claude: not found');
  });

  it('an expired login is stopped and forgotten', async () => {
    const runtime = new FakeRuntime().script({ output: SCREEN, hang: true });
    const { l } = logins(runtime, { ttlMs: 50 });
    await l.start(LOGIN);
    await new Promise((r) => setTimeout(r, 120));
    expect(l.pending).toBe(0);
    await expect(l.code(LOGIN, 'a#b')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('a node without the Claude CLI installs it first, then reaches the sign-in URL with it on PATH (VM-1851)', async () => {
    const installs: string[] = [];
    const tools = new ToolManager({
      dataDir: data,
      registry: { latest: () => Promise.resolve('2.1.400') },
      installer: fakeInstaller(installs),
    });
    const runtime = new FakeRuntime().script({ output: SCREEN, hang: true });
    const { l, logged } = logins(runtime, { ensureCli: () => tools.ensureCurrent('claude') });
    await expect(l.start(LOGIN)).resolves.toMatchObject({ url: URL });
    expect(installs).toEqual(['@anthropic-ai/claude-code@2.1.400']);
    expect(await data.currentTool('claude')).toBe('2.1.400');
    expect(runtime.started[0]!.env.PATH).toContain('/claude/2.1.400/bin');
    expect(logged.join('\n')).toContain('installed claude 2.1.400 (first use)');
    await l.cancel(LOGIN);
  });

  it('a failed first-use install fails the login without starting a container (VM-1851)', async () => {
    const runtime = new FakeRuntime().script({ output: SCREEN, hang: true });
    const { l } = logins(runtime, { ensureCli: () => Promise.reject(new Error('npm ERR! 404')) });
    await expect(l.start(LOGIN)).rejects.toMatchObject({
      code: 'failed',
      message: expect.stringContaining('installing the Claude CLI failed: npm ERR! 404'),
    });
    expect(runtime.started).toHaveLength(0);
    expect(l.pending).toBe(0);
  });
});
