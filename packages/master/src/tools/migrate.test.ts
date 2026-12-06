// Package-list migration (SPEC §17.32.1, task VM-873): packages.shared/project move into the tool lists with a dry
// run first; the derived Nix profiles of every node stay the same or grow; apply refuses a shrink.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { ConfigService } from '../config/index.js';
import type { MasterDatabase } from '../db/index.js';
import { projectWanted, sharedWanted } from '../packages/service.js';
import { resolveConfig, type ConfigOverrides } from '@vibem/shared';
import { ToolMigrationService } from './migrate.js';
import { entryRunInstalls } from './preinstall.js';

let mdb: MasterDatabase;
let config: ConfigService;
beforeEach(() => {
  mdb = memoryDb();
  config = new ConfigService({ db: mdb });
});
afterEach(() => mdb.close());

/** The global preinstall list of the reference installation (2026-12-06). */
const PROD_PREINSTALL = [
  'claude',
  'codex',
  'playwright',
  'ripgrep',
  'fd',
  'ast-grep',
  'jq',
  'yq',
  'sqlite3',
  'gitleaks',
  'shellcheck',
  'mcp-playwright',
  'mcp-context7',
  'mcp-gitea',
  'playwright-firefox',
  'playwright-webkit',
  'difftastic',
  'scc',
  'pandoc',
  'mermaid-cli',
  'graphviz',
  'hadolint',
  'semgrep',
  'hyperfine',
  'k6',
  'tea',
  'git-lfs',
  'gh',
  'act',
  'ffmpeg',
  'imagemagick',
  'go',
  'rustup',
  'java',
  'bun',
  'deno',
  'mcp-chrome-devtools',
  'mcp-fetch',
];

const service = () =>
  new ToolMigrationService({
    repos: mdb.repos,
    config,
    describe: (attrs) => Promise.resolve(new Map(attrs.map((a) => [a, `the ${a} package`] as [string, string]))),
  });

/** A prod-shaped config: the reference preinstall list, a shared list overlapping it, project lists, an exclusion. */
function seedProdShape() {
  mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.create({ name: 'deck', url: 'http://deck', arch: 'amd64' } as never);
  mdb.repos.config.put({
    tools: { preinstall: PROD_PREINSTALL, exclude: { pi: ['trivy'] } },
    // ripgrep/jq overlap the preinstall list; trivy is a seed entry pi excludes; cowsay is in no catalog entry.
    packages: { shared: ['ripgrep', 'jq', 'trivy', 'cowsay'], pins: { cowsay: 'e'.repeat(40) } },
  });
  const vm = mdb.repos.projects.create({ slug: 'vibe-machine', name: 'VibeMachine' });
  mdb.repos.projects.update(vm.id, {
    config_overrides: { docker_in_run: { enabled: true }, packages: { project: ['docker-client', 'crane', 'gdb'] } },
  });
  const other = mdb.repos.projects.create({ slug: 'reader', name: 'Reader' });
  mdb.repos.projects.update(other.id, { config_overrides: { tools: { project: ['nix:hello'] } } });
  const plain = mdb.repos.projects.create({ slug: 'plain', name: 'Plain' });
  return {
    vm: mdb.repos.projects.get(vm.id)!,
    other: mdb.repos.projects.get(other.id)!,
    plain: mdb.repos.projects.get(plain.id)!,
  };
}

describe('package-list migration (task VM-873)', () => {
  it('dry run on a prod-shaped config: per-layer diff, no change, profiles equal', async () => {
    const { vm } = seedProdShape();
    const before = JSON.stringify([mdb.repos.config.get()?.data, mdb.repos.projects.list()]);
    const r = await service().migrate(true, 'owner');
    expect(r).toMatchObject({ dry_run: true, applied: false, custom_added: ['cowsay'] });
    expect(JSON.stringify([mdb.repos.config.get()?.data, mdb.repos.projects.list()])).toBe(before);
    const global = r.layers.find((l) => l.layer === 'global')!;
    expect(global.before['packages.shared']).toEqual(['ripgrep', 'jq', 'trivy', 'cowsay']);
    expect(global.after['packages.shared']).toBeUndefined();
    // trivy: pi excludes the catalog name, so it moves as nix:trivy (the legacy list ignored exclusions).
    expect(global.after['tools.preinstall']).toEqual([...PROD_PREINSTALL, 'nix:trivy', 'cowsay']);
    const project = r.layers.find((l) => l.project === 'vibe-machine')!;
    expect(project.after).toEqual({ 'tools.project': ['nix:docker-client', 'nix:crane', 'nix:gdb'] });
    expect(r.layers.map((l) => l.project)).toEqual([null, 'vibe-machine']); // reader has only a tool list
    expect(r.profiles.every((p) => p.lost.length === 0)).toBe(true);
    expect(r.profiles.find((p) => p.project_id === vm.id && p.node_id === null)?.after).toEqual([
      'crane',
      'docker-client',
      'gdb',
    ]);
  });

  it('apply: legacy keys gone, the same packages derived from the tool lists, other keys kept, undo-able history', async () => {
    const { vm, other, plain } = seedProdShape();
    const wasShared = sharedWanted(mdb.repos).sort();
    const wasVm = projectWanted(mdb.repos, vm).sort();
    const r = await service().migrate(false, 'owner');
    expect(r.applied).toBe(true);
    const global = mdb.repos.config.get()?.data as Record<string, Record<string, unknown>>;
    expect(global.packages).toEqual({ pins: { cowsay: 'e'.repeat(40) } });
    expect(global.tools!.custom).toEqual({
      cowsay: { attr: 'cowsay', category: 'custom', description: 'the cowsay package' },
    });
    expect(sharedWanted(mdb.repos).sort()).toEqual(wasShared);
    expect(mdb.repos.projects.get(vm.id)?.config_overrides).toEqual({
      docker_in_run: { enabled: true },
      tools: { project: ['nix:docker-client', 'nix:crane', 'nix:gdb'] },
    });
    expect(projectWanted(mdb.repos, mdb.repos.projects.get(vm.id)!).sort()).toEqual(wasVm);
    expect(mdb.repos.projects.get(other.id)?.config_overrides).toEqual({ tools: { project: ['nix:hello'] } });
    expect(mdb.repos.projects.get(plain.id)?.config_overrides ?? {}).toEqual({});
    // A second run has nothing left to do.
    expect((await service().migrate(true, 'owner')).layers).toEqual([]);
  });

  it('a global packages.project default reaches projects that inherit it and those with their own tool list', async () => {
    mdb.repos.config.put({ packages: { project: ['hello'] } });
    const inherits = mdb.repos.projects.create({ slug: 'a', name: 'A' });
    const own = mdb.repos.projects.create({ slug: 'b', name: 'B' });
    mdb.repos.projects.update(own.id, { config_overrides: { tools: { project: ['jq'] } } });
    const r = await service().migrate(false, 'owner');
    expect(r.profiles.every((p) => p.lost.length === 0)).toBe(true);
    expect(mdb.repos.config.get()?.data).toEqual({ tools: { project: ['nix:hello'] } });
    expect(projectWanted(mdb.repos, mdb.repos.projects.get(inherits.id)!)).toEqual(['hello']);
    // B's own list would hide the global default: the migration writes the inherited package into it.
    expect(mdb.repos.projects.get(own.id)?.config_overrides).toEqual({ tools: { project: ['jq', 'nix:hello'] } });
  });

  it('tools.require joins tools.project per layer; what runs install stays the same (VM-896)', async () => {
    mdb.repos.config.put({ tools: { require: ['playwright'] } });
    const make = (slug: string, overrides: Record<string, unknown>) => {
      const p = mdb.repos.projects.create({ slug, name: slug });
      if (Object.keys(overrides).length) mdb.repos.projects.update(p.id, { config_overrides: overrides });
      return p.id;
    };
    const ids = {
      inherits: make('a', {}),
      ownList: make('b', { tools: { project: ['jq'] } }),
      ownRequire: make('c', { tools: { require: ['axe'] } }),
      cancels: make('d', { tools: { require: [] } }),
    };
    // What a run of the project installs: tools.require plus the tool entries of tools.project (dispatch reads both).
    const runTools = (id: string) => {
      const global = mdb.repos.config.get()?.data as ConfigOverrides | undefined;
      const project = mdb.repos.projects.get(id)!.config_overrides as ConfigOverrides;
      const t = resolveConfig({ ...(global ? { global } : {}), project }).config.tools;
      return [...new Set([...t.require, ...entryRunInstalls(t.project, t.custom).tools])].sort();
    };
    const before = Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, runTools(id)]));
    expect(before).toEqual({ inherits: ['playwright'], ownList: ['playwright'], ownRequire: ['axe'], cancels: [] });
    const dry = await service().migrate(true, 'owner');
    expect(dry.layers.find((l) => l.layer === 'global')).toMatchObject({
      before: { 'tools.require': ['playwright'] },
      after: { 'tools.project': ['playwright'] },
    });
    expect((await service().migrate(false, 'owner')).applied).toBe(true);
    expect(mdb.repos.config.get()?.data).toEqual({ tools: { project: ['playwright'] } });
    const cfg = (id: string) => mdb.repos.projects.get(id)?.config_overrides ?? {};
    expect(cfg(ids.inherits)).toEqual({});
    expect(cfg(ids.ownList)).toEqual({ tools: { project: ['jq', 'playwright'] } });
    expect(cfg(ids.ownRequire)).toEqual({ tools: { project: ['axe'] } });
    expect(cfg(ids.cancels)).toEqual({ tools: { project: [] } });
    expect(Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, runTools(id)]))).toEqual(before);
    expect((await service().migrate(true, 'owner')).layers).toEqual([]);
  });

  it("drops a project layer's packages.shared (never read there), leaving its tool lists alone (VM-916)", async () => {
    mdb.repos.config.put({ tools: { preinstall: ['jq'] } });
    const p = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    mdb.repos.projects.update(p.id, {
      config_overrides: { packages: { shared: ['ripgrep', 'jq', 'htop'], pins: { htop: 'a'.repeat(40) } } },
    });
    const dry = await service().migrate(true, 'owner');
    expect(dry.layers).toEqual([
      {
        layer: 'project',
        project_id: p.id,
        project: 'shop',
        before: { 'packages.shared': ['ripgrep', 'jq', 'htop'] },
        after: {},
      },
    ]);
    expect(dry.profiles.every((r) => r.lost.length === 0)).toBe(true);
    expect((await service().migrate(false, 'owner')).applied).toBe(true);
    // Pins stay; no tools.project appears (it would freeze what the project inherits).
    expect(mdb.repos.projects.get(p.id)?.config_overrides).toEqual({ packages: { pins: { htop: 'a'.repeat(40) } } });
    expect((await service().migrate(true, 'owner')).layers).toEqual([]);
  });

  it('nothing to migrate: no layers, nothing applied', async () => {
    mdb.repos.config.put({ tools: { preinstall: ['jq'] } });
    expect(await service().migrate(false, 'owner')).toMatchObject({ applied: false, layers: [] });
  });
});
