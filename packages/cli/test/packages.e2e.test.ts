// CLI package commands (task 298): `vibem pkg install|ls|rm|pin|sync|gc` against a master with a joined node whose
// package handler is a fake (the node side is covered by packages/node and packages/master tests).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { NixpkgsSource } from '../../master/src/packages/nixpkgs.js';
import { NodeAgent, joinMaster, nodeHello } from '../../node/src/index.js';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

const REV = '0dc498bfe49baeb18b0f9891e800b53bb2603193';
const NEXT = 'f'.repeat(40);
const RELEASES: Record<string, Record<string, string>> = {
  [REV]: { ripgrep: '15.1.0', 'ripgrep-all': '0.10.9', jq: '1.8.1' },
  [NEXT]: { ripgrep: '15.2.0', jq: '1.8.1', cowsay: '3.8.4', sl: '5.05', figlet: '2.2.5' },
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
/** What the fake node holds per profile (`shared` or a project id), as the last converge left it. */
const held = new Map<string, string[]>([['shared', ['ripgrep']]]);

beforeEach(async () => {
  // A fresh master and node per test: no test depends on what another left behind (VM-1528).
  converged.length = 0;
  held.clear();
  held.set('shared', ['ripgrep']);
  m = await startTestMaster({ nixpkgsSource: fakeNixpkgs });
  const join = m.app.nodes!.createJoinToken({ name: 'pi' });
  const joined = await joinMaster({ master: m.url, joinToken: join.secret, name: 'pi', hello: nodeHello() });
  agent = new NodeAgent({
    master: m.url,
    token: joined.token,
    hello: () => nodeHello({ arch: 'arm64' }),
    heartbeat: () => ({ cpu: 1, ram: { total_mb: 8000, free_mb: 6000 } }),
    packages: {
      // Project profiles follow the converges; the shared one stays at ripgrep (the first test expects jq missing).
      converge: async (input) => {
        converged.push(input);
        for (const p of input.profiles) {
          if (p.project_id)
            held.set(
              p.project_id,
              p.attrs.map((a) => a.split('@')[0]!),
            );
        }
        return { revision: input.revision, profiles: [] };
      },
      list: async () => ({
        bootstrapped: true,
        profiles: [...held].map(([key, attrs]) => ({
          scope: key === 'shared' ? ('shared' as const) : ('project' as const),
          ...(key === 'shared' ? {} : { project_id: key }),
          packages: attrs.map((attr) => ({
            attr,
            version: attr === 'ripgrep' ? '15.1.0' : '1.0',
            revision: REV,
            store_paths: [],
          })),
        })),
      }),
      gc: async () => ({ freed_mb: 1, deleted_paths: 2 }),
    },
  });
  agent.start();
  const end = Date.now() + 8000;
  while (agent.state !== 'connected' && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
});
afterEach(async () => {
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
    // `pkg install|rm` are deprecated aliases of `tool add|rm` (task VM-874): they edit the global tool list.
    const installed = await vibem(['pkg', 'install', 'ripgrep', 'jq']);
    expect(installed.code).toBe(0);
    expect(installed.out[0]).toBe('global tool list (every node):');
    expect(installed.out).toContainEqual(expect.stringMatching(/^ {2}ripgrep {2}nix {2}/));
    expect(installed.out).toContainEqual(expect.stringMatching(/^ {2}jq {2}nix {2}/));
    expect(installed.out.at(-1)).toContain('package_sync');
    expect(installed.err.join('\n')).toMatch(
      /^warning: deprecated: vibem pkg install — removed in v\d+\.\d+\.\d+ on or after \d{4}-\d{2}-\d{2}; use vibem tool add$/m,
    );
    const ls = await vibem(['pkg', 'ls']);
    expect(ls.code).toBe(0);
    expect(ls.out[0]).toBe('shared list: ripgrep jq');
    expect(ls.out[1]).toBe(`nixpkgs ${REV.slice(0, 12)} (nixos-26.05), agent policy catalog`);
    expect(ls.out).toContainEqual(expect.stringMatching(/^pi {2}pending {2}ripgrep 15\.1\.0 {2}jq$/));
    expect((await vibem(['pkg', 'rm', 'jq'])).out).toEqual([
      'global tool list (every node):',
      expect.stringMatching(/^ {2}ripgrep {2}nix {2}/),
    ]);
    expect((await vibem(['pkg', 'pin', 'ripgrep', 'a'.repeat(40)])).out).toEqual([
      `pinned: ripgrep @ ${'a'.repeat(12)}`,
    ]);
    expect((await vibem(['pkg', 'pin', 'ripgrep', '--unpin'])).out).toEqual(['no pinned packages']);
    expect((await vibem(['pkg', 'pin', 'ripgrep'])).code).toBe(2);
    // A pin goes with the package's last list entry (task 307).
    await vibem(['pkg', 'install', 'jq']);
    await vibem(['pkg', 'pin', 'jq', 'b'.repeat(40)]);
    await vibem(['pkg', 'rm', 'jq']);
    expect((await vibem(['pkg', 'pin', 'ripgrep', '--unpin'])).out).toEqual(['no pinned packages']);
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
    expect((await vibem(['tool', 'add', 'ripgrep'])).code).toBe(0);
    const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
    expect(await main(['pkg', 'search', 'rip'], io)).toBe(0);
    expect(io.stderr.join('\n')).toMatch(/indexing nixpkgs for search/);
    expect(io.stderr.join('\n')).toContain(`nixpkgs ${REV.slice(0, 12)} (the cluster revision)`);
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

  it(
    'inside a run: catalog packages install at once, others wait for the owner (task 305)',
    { timeout: 30_000 },
    async () => {
      const project = m.db.repos.projects.create({ slug: 'demo', name: 'Demo' });
      const node = m.app.nodes!.list().find((n) => n.name === 'pi')!;
      const run = m.db.repos.runs.create({
        project_id: project.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        task_ids: [],
      } as never);
      m.db.repos.runs.update(run.id, { status: 'running', node_id: node.id } as never);
      const env = {
        VIBEM_API: m.url,
        VIBEM_TOKEN: m.tokens.create({ scope: `run:${run.id}` }).secret,
        VIBEM_RUN_ID: run.id,
      };
      const approvalItem = async () => {
        for (let i = 0; i < 250; i++) {
          const item = m.db.repos.inbox.list({ status: 'open' }).find((x) => x.gate === 'package_install');
          if (item) return item;
          await new Promise((r) => setTimeout(r, 20));
        }
        throw new Error('no approval item');
      };
      const answer = (id: string, body: object) =>
        fetch(`${m.url}/api/v1/inbox/${id}/answer`, {
          method: 'POST',
          headers: { authorization: `Bearer ${m.owner}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });

      const io = fakeIO({ env });
      expect(await main(['pkg', 'install', 'jq'], io)).toBe(0);
      expect(io.stdout).toEqual(['installing jq for demo…', 'installed: jq (on PATH in this session)']);

      // Not in the catalog: the CLI waits until the owner approves and the node has it.
      // A real (short) pause between polls, so the owner's answer below arrives while the CLI waits.
      const realSleep = <T extends object>(x: T) =>
        Object.assign(x, { sleep: () => new Promise<void>((r) => setTimeout(r, 20)) });
      const waiting = realSleep(fakeIO({ env }));
      const done = main(['pkg', 'install', 'cowsay', '--reason', 'banner'], waiting);
      const item = await approvalItem();
      expect(item.title).toBe('Install cowsay for demo');
      expect((await answer(item.id, { option: 'approve' })).status).toBe(200);
      expect(await done).toBe(0);
      expect(waiting.stdout[0]).toMatch(/^asked the owner to approve cowsay \(inbox [0-9A-Z]{26}\); waiting…$/);
      expect(waiting.stdout.at(-1)).toBe('installed: cowsay (on PATH in this session)');

      // --no-wait says it does not wait (task 307).
      const nowait = fakeIO({ env });
      expect(await main(['pkg', 'install', 'figlet', '--no-wait'], nowait)).toBe(0);
      expect(nowait.stdout).toEqual([
        expect.stringMatching(/^asked the owner to approve figlet \(inbox [0-9A-Z]{26}\); not waiting \(--no-wait\)$/),
      ]);
      const figlet = m.db.repos.inbox.list({ status: 'open' }).find((x) => x.title === 'Install figlet for demo')!;
      await answer(figlet.id, { option: 'reject' });

      // Rejected: exit 1 with the owner's text.
      const rejected = realSleep(fakeIO({ env }));
      const pending = main(['pkg', 'install', 'sl'], rejected);
      await answer((await approvalItem()).id, { option: 'reject', text: 'not needed' });
      expect(await pending).toBe(1);
      expect(rejected.stderr.join('\n')).toContain('package request rejected: not needed');
    },
  );

  it('tool catalog: grouped listing, search, custom add/rm (task 296)', async () => {
    // ripgrep on the global tool list (tools.preinstall, task VM-874); the newer nixpkgs (with cowsay), indexed.
    expect((await vibem(['tool', 'add', 'ripgrep'])).code).toBe(0);
    expect((await vibem(['pkg', 'update-nixpkgs', '--apply'])).code).toBe(0);
    expect((await vibem(['pkg', 'search', 'cowsay'])).code).toBe(0);
    const list = await vibem(['tool', 'catalog']);
    expect(list.code).toBe(0);
    expect(list.out).toContain('search:');
    expect(list.out).toContainEqual(
      expect.stringMatching(/^ {2}ripgrep ★ {2}preinstall {2}nix:ripgrep {2}~6 MB {2}Very fast/),
    );
    expect(list.out.at(-1)).toBe('preinstall: ripgrep');
    const found = await vibem(['tool', 'catalog', '--search', 'dockerfile']);
    expect(found.out).toEqual(['quality:', expect.stringMatching(/^ {2}hadolint /), 'preinstall: ripgrep']);
    expect(
      (await vibem(['tool', 'catalog', 'add', 'cowsay', '--nix', 'cowsay', '--description', 'Talking cow'])).out[0],
    ).toMatch(/^added cowsay \(nixpkgs cowsay\)/);
    expect((await vibem(['tool', 'catalog', '--search', 'cow'])).out).toEqual([
      'custom:',
      expect.stringMatching(/^ {2}cowsay {2}on demand {2}nix:cowsay {2}- {2}Talking cow \(custom\)$/),
      'preinstall: ripgrep',
    ]);
    expect((await vibem(['tool', 'catalog', 'add', 'x'])).code).toBe(2);
    // With the index built, unknown attributes are refused like pkg install (task 307).
    const bad = await vibem(['tool', 'catalog', 'add', 'bad', '--nix', 'nosuchpkgxyz', '--description', 'x']);
    expect(bad.code).toBe(1);
    expect(bad.err.join('\n')).toMatch(/nixpkgs has no package nosuchpkgxyz/);
    expect((await vibem(['tool', 'catalog', 'rm', 'cowsay'])).out).toEqual(['removed cowsay']);
  });
  it('tool add|rm|ls|search|migrate: one tool list (task VM-874)', async () => {
    const project = m.db.repos.projects.create({ slug: 'tl', name: 'Tool list' });
    // The newer nixpkgs revision (it has sl, figlet and cowsay).
    expect((await vibem(['pkg', 'update-nixpkgs', '--apply'])).code).toBe(0);
    // A catalog name stays, a known attribute outside the catalog becomes a custom entry (owner).
    const added = await vibem(['tool', 'add', 'jq', 'sl']);
    expect(added.code).toBe(0);
    expect(added.out).toContainEqual(expect.stringMatching(/^ {2}sl {2}nix {2}the sl tool$/));
    expect(added.out).toContain('new custom catalog entries: sl');
    expect(added.err).toEqual([]);
    // The owner's add of a non-catalog package to a project list also creates a custom entry; ls -p shows it.
    expect((await vibem(['tool', 'add', 'figlet', '-p', 'tl'])).out).toContain('new custom catalog entries: figlet');
    expect((await vibem(['tool', 'ls', '-p', 'tl'])).out).toEqual([
      'project tool list:',
      expect.stringMatching(/^ {2}figlet {2}nix {2}the figlet tool$/),
    ]);
    expect(m.db.repos.projects.get(project.id)?.config_overrides).toEqual({ tools: { project: ['figlet'] } });
    // npm tools join project lists too: runs install them before they start (VM-896).
    const npm = await vibem(['tool', 'add', 'playwright', '-p', 'tl']);
    expect(npm.code).toBe(0);
    expect(npm.out).toContainEqual(expect.stringMatching(/^ {2}playwright {2}tool {2}/));
    expect(m.db.repos.projects.get(project.id)?.config_overrides).toEqual({
      tools: { project: ['figlet', 'playwright'] },
    });
    // tool ls without --node = the global list; with --node = the node's installed tools (unchanged).
    const ls = await vibem(['tool', 'ls']);
    expect(ls.out[0]).toBe('global tool list (every node):');
    expect(ls.out).toContainEqual(expect.stringMatching(/^ {2}sl {2}nix/));
    expect((await vibem(['tool', 'rm', 'sl', 'jq'])).out).not.toContainEqual(expect.stringMatching(/^ {2}(sl|jq) /));
    // search: catalog entries and nixpkgs packages in one answer.
    const found = await vibem(['tool', 'search', 'cow']);
    expect(found.code).toBe(0);
    expect(found.out).toEqual([
      'catalog:',
      '  (no match)',
      'nixpkgs:',
      expect.stringMatching(/^ {2}cowsay {2}3\.8\.4 {2}the cowsay tool$/),
      'add one with vibem tool add <name|attr> [-p <project>]',
    ]);
    // migrate: a dry run by default, --apply changes; the shared legacy list moves into the global tool list.
    m.db.repos.config.put({ ...(m.db.repos.config.get()?.data ?? {}), packages: { shared: ['cowsay'] } } as never);
    // A project layer's packages.shared is never read: the migration drops it and says so (VM-916).
    m.db.repos.projects.update(project.id, {
      config_overrides: { ...m.db.repos.projects.get(project.id)!.config_overrides, packages: { shared: ['htop'] } },
    });
    const dry = await vibem(['tool', 'migrate']);
    expect(dry.out).toContainEqual('  packages.shared: htop → (unset)');
    expect(dry.out).toContainEqual(
      '  (packages.shared counts on the global layer only: this copy had no effect and is dropped)',
    );
    expect(dry.out).toContainEqual('  packages.shared: cowsay → (unset)');
    expect(dry.out.slice(-2)).toEqual(['every node keeps every package', 'dry run: --apply to change']);
    const applied = await vibem(['tool', 'migrate', '--apply']);
    expect(applied.out.at(-1)).toBe('applied (vibem config history shows it; undo per layer)');
    expect((await vibem(['tool', 'migrate'])).out).toEqual([
      'nothing to migrate: no packages.shared / packages.project left',
    ]);
  });
});
