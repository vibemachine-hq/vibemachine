// CLI package commands (task 298): `vibem pkg install|ls|rm|pin|sync|gc` against a master with a joined node whose
// package handler is a fake (the node side is covered by packages/node and packages/master tests).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NixpkgsSource } from '../../master/src/packages/nixpkgs.js';
import { NodeAgent, joinMaster, nodeHello } from '../../node/src/index.js';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

const REV = '0dc498bfe49baeb18b0f9891e800b53bb2603193';
const NEXT = 'f'.repeat(40);
const RELEASES: Record<string, Record<string, string>> = {
  [REV]: { ripgrep: '15.1.0', 'ripgrep-all': '0.10.9', jq: '1.8.1' },
  [NEXT]: { ripgrep: '15.2.0', jq: '1.8.1' },
};
const fakeNixpkgs: NixpkgsSource = {
  current: () => Promise.resolve({ revision: NEXT, release: `rel/${NEXT}` }),
  release: (_c, rev) => Promise.resolve(RELEASES[rev] ? `rel/${rev}` : null),
  packages: (release) =>
    Promise.resolve(
      (async function* () {
        const pkgs = RELEASES[release.slice(4)]!;
        yield new TextEncoder().encode(
          JSON.stringify({
            packages: Object.fromEntries(
              Object.entries(pkgs).map(([a, v]) => [a, { version: v, meta: { description: `the ${a} tool` } }]),
            ),
          }),
        );
      })(),
    ),
};
let m: TestMaster;
let agent: NodeAgent;
const converged: unknown[] = [];

beforeAll(async () => {
  m = await startTestMaster({ nixpkgsSource: fakeNixpkgs });
  const join = m.app.nodes!.createJoinToken({ name: 'pi' });
  const joined = await joinMaster({ master: m.url, joinToken: join.secret, name: 'pi', hello: nodeHello() });
  agent = new NodeAgent({
    master: m.url,
    token: joined.token,
    hello: () => nodeHello({ arch: 'arm64' }),
    heartbeat: () => ({ cpu: 1, ram: { total_mb: 8000, free_mb: 6000 } }),
    packages: {
      converge: async (input) => {
        converged.push(input);
        return { revision: input.revision, profiles: [] };
      },
      list: async () => ({
        bootstrapped: true,
        profiles: [
          { scope: 'shared', packages: [{ attr: 'ripgrep', version: '15.1.0', revision: REV, store_paths: [] }] },
        ],
      }),
      gc: async () => ({ freed_mb: 1, deleted_paths: 2 }),
    },
  });
  agent.start();
  const end = Date.now() + 8000;
  while (agent.state !== 'connected' && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
});
afterAll(async () => {
  agent.stop();
  await m.close();
});

async function vibem(argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

describe('vibem pkg', () => {
  it('install, ls, rm, pin/unpin, sync and gc', async () => {
    const installed = await vibem(['pkg', 'install', 'ripgrep', 'jq']);
    expect(installed).toMatchObject({ code: 0, out: ['shared: ripgrep jq', expect.stringContaining('package_sync')] });
    const ls = await vibem(['pkg', 'ls']);
    expect(ls.code).toBe(0);
    expect(ls.out[0]).toBe('shared list: ripgrep jq');
    expect(ls.out[1]).toBe(`nixpkgs ${REV.slice(0, 12)} (nixos-26.05), agent policy catalog`);
    expect(ls.out).toContainEqual(expect.stringMatching(/^pi {2}pending {2}ripgrep 15\.1\.0 {2}jq$/));
    expect((await vibem(['pkg', 'rm', 'jq'])).out).toEqual(['shared: ripgrep']);
    expect((await vibem(['pkg', 'pin', 'ripgrep', 'a'.repeat(40)])).out).toEqual([
      `pinned: ripgrep @ ${'a'.repeat(12)}`,
    ]);
    expect((await vibem(['pkg', 'pin', 'ripgrep', '--unpin'])).out).toEqual(['no pinned packages']);
    expect((await vibem(['pkg', 'pin', 'ripgrep'])).code).toBe(2);
    const sync = await vibem(['pkg', 'sync']);
    expect(sync.out[0]).toMatch(/^queued [0-9A-Z]{26} \(vibem job show <id>\)$/);
    expect((await vibem(['pkg', 'gc', '--node', 'pi'])).out[0]).toMatch(/^queued /);
    const json = JSON.parse((await vibem(['pkg', 'ls', '--json'])).out.join('\n')) as { wanted: string[] };
    expect(json.wanted).toEqual(['ripgrep']);
    // A project list needs an existing project; bad attributes are refused.
    expect((await vibem(['pkg', 'install', 'hello', '-p', 'nope'])).code).not.toBe(0);
    expect((await vibem(['pkg', 'install', "rg';x"])).code).not.toBe(0);
  });

  it('search waits for the index on first use; update-nixpkgs previews and applies (task 304)', async () => {
    const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
    expect(await main(['pkg', 'search', 'rip'], io)).toBe(0);
    expect(io.stderr.join('\n')).toMatch(/indexing nixpkgs for search/);
    expect(io.stdout).toEqual(['ripgrep  15.1.0  the ripgrep tool', 'ripgrep-all  0.10.9  the ripgrep-all tool']);
    expect((await vibem(['pkg', 'search', 'zzz'])).out).toEqual([
      `no nixpkgs package matches "zzz" (nixpkgs ${REV.slice(0, 12)})`,
    ]);

    const preview = await vibem(['pkg', 'update-nixpkgs']);
    expect(preview.code).toBe(0);
    expect(preview.out).toEqual([
      `nixos-26.05: ${REV.slice(0, 12)} → ${NEXT.slice(0, 12)}`,
      'ripgrep  15.1.0 → 15.2.0  shared',
      '0 listed package(s) unchanged',
      'run again with --apply to switch',
    ]);
    const applied = await vibem(['pkg', 'update-nixpkgs', '--apply']);
    expect(applied.out.at(-1)).toBe(`switched to ${NEXT.slice(0, 12)}; nodes re-install in package_sync jobs`);
    expect((await vibem(['pkg', 'ls'])).out[1]).toBe(
      `nixpkgs ${NEXT.slice(0, 12)} (nixos-26.05), agent policy catalog`,
    );
  });
});
