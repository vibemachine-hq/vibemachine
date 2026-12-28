// One tool list (SPEC §17.32.1, task VM-872): tools.preinstall / tools.project are the edited lists, the Nix profiles
// are derived from them (still unioned with the legacy packages.* lists), agent requests land in tools.project and the
// agent policy keeps its legacy name per layer.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { ConfigService } from '../config/index.js';
import type { MasterDatabase } from '../db/index.js';
import {
  agentPolicy,
  desiredPackages,
  PackageService,
  projectTools,
  projectWanted,
  sharedWanted,
} from '../packages/service.js';
import { customNameFor, ToolListService } from './list.js';

let mdb: MasterDatabase;
let config: ConfigService;
beforeEach(() => {
  mdb = memoryDb();
  config = new ConfigService({ db: mdb });
});
afterEach(() => mdb.close());

const owner = { kind: 'owner' as const, actor: 'owner' };

function lists(opts: { known?: string[] } = {}) {
  return new ToolListService({
    repos: mdb.repos,
    config,
    ...(opts.known
      ? {
          assertKnown: (attrs: readonly string[]) => {
            const unknown = attrs.filter((a) => !opts.known!.includes(a));
            return unknown.length ? Promise.reject(new Error(`unknown ${unknown.join(',')}`)) : Promise.resolve();
          },
          describe: (attrs: readonly string[]) =>
            Promise.resolve(new Map(attrs.map((a) => [a, `the ${a} package`] as [string, string]))),
        }
      : {}),
  });
}

describe('tool lists (task VM-872)', () => {
  it('derives the shared and project Nix profiles from the tool lists, unioned with the legacy lists', () => {
    const p = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    mdb.repos.config.put({
      tools: { preinstall: ['codex', 'jq', 'nix:hello'] },
      packages: { shared: ['tree'] },
    });
    mdb.repos.projects.update(p.id, {
      config_overrides: { tools: { project: ['ripgrep', 'nix:ffmpeg'] }, packages: { project: ['redis'] } },
    });
    const project = mdb.repos.projects.get(p.id)!;
    // codex is an npm tool (tool_preinstall), jq a seed nix entry, hello a raw attribute.
    expect(sharedWanted(mdb.repos).sort()).toEqual(['hello', 'jq', 'tree']);
    expect(projectWanted(mdb.repos, project).sort()).toEqual(['ffmpeg', 'redis', 'ripgrep']);
    const desired = desiredPackages(mdb.repos);
    expect(desired.profiles.find((x) => x.scope === 'project')?.attrs.sort()).toEqual(['ffmpeg', 'redis', 'ripgrep']);
  });

  it('a custom entry sends its check to the profiles that hold its package (VM-2844)', () => {
    const p = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    const own = (attr: string, smoke?: string) => ({
      attr,
      category: 'custom',
      description: 'd',
      ...(smoke ? { smoke } : {}),
    });
    mdb.repos.config.put({
      tools: { preinstall: ['jq', 'cow'], custom: { cow: own('cowsay', 'cowsay hi'), fig: own('figlet') } },
    });
    mdb.repos.projects.update(p.id, { config_overrides: { tools: { project: ['fig'] } } });
    const { profiles } = desiredPackages(mdb.repos);
    expect(profiles.find((x) => x.scope === 'shared')!.smoke).toEqual({ cowsay: 'cowsay hi' });
    expect(profiles.find((x) => x.scope === 'project')).not.toHaveProperty('smoke');
  });

  it('owner adds: catalog names stay, a known attribute becomes its entry, an unknown one a custom entry', async () => {
    const out = await lists({ known: ['hello', 'python3Packages.requests'] }).edit(owner, {
      add: ['codex', 'ripgrep', 'hello', 'nix:python3Packages.requests'],
    });
    expect(out.scope).toBe('global');
    expect(out.custom_added).toEqual(['hello', 'python3packages-requests']);
    expect(out.entries.map((e) => e.entry)).toEqual(['codex', 'ripgrep', 'hello', 'python3packages-requests']);
    const tools = (mdb.repos.config.get()?.data as { tools: Record<string, unknown> }).tools;
    expect(tools.preinstall).toEqual(['codex', 'ripgrep', 'hello', 'python3packages-requests']);
    expect(tools.custom).toEqual({
      hello: { attr: 'hello', category: 'custom', description: 'the hello package' },
      'python3packages-requests': {
        attr: 'python3Packages.requests',
        category: 'custom',
        description: 'the python3Packages.requests package',
      },
    });
    expect(sharedWanted(mdb.repos)).toEqual(expect.arrayContaining(['ripgrep', 'hello', 'python3Packages.requests']));
    // The next add of the same attribute finds the custom entry instead of making another one.
    const again = await lists().edit(owner, { add: ['hello'] });
    expect(again.custom_added).toEqual([]);
    // Unknown attributes are refused before anything changes.
    await expect(lists({ known: [] }).edit(owner, { add: ['nope'] })).rejects.toThrow(/unknown nope/);
  });

  it('a project controller gets nix:<attr> in its own project list and leaves the catalog alone', async () => {
    const a = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    const b = mdb.repos.projects.create({ slug: 'beta', name: 'Beta' });
    const ctl = { kind: 'controller' as const, project: a.id, actor: 'controller:alpha' };
    const out = await lists().edit(ctl, { add: ['hello', 'jq'] });
    expect(out).toMatchObject({ scope: 'project', project_id: a.id, custom_added: [] });
    expect(out.entries.map((e) => [e.entry, e.source, e.attr])).toEqual([
      ['nix:hello', 'nix', 'hello'],
      ['jq', 'nix', 'jq'],
    ]);
    expect(mdb.repos.projects.get(a.id)?.config_overrides).toEqual({ tools: { project: ['nix:hello', 'jq'] } });
    expect(mdb.repos.config.get()?.data ?? {}).toEqual({});
    // Another project or the global list: refused.
    await expect(lists().edit(ctl, { add: ['jq'], project: b.slug })).rejects.toThrow(/another project/);
    // Removing by attribute drops the entry whatever form it has.
    const removed = await lists().edit(ctl, { remove: ['hello', 'nix:jq'] });
    expect(removed.entries).toEqual([]);
  });

  it('a project list takes npm tools and MCP servers too (VM-896)', async () => {
    const a = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    const list = await lists().edit(owner, { add: ['playwright', 'mcp-context7', 'jq'], project: a.slug });
    expect(list.entries.map((e) => [e.entry, e.source])).toEqual([
      ['playwright', 'tool'],
      ['mcp-context7', 'mcp'],
      ['jq', 'nix'],
    ]);
    // Only the nix entry reaches the project's profile; the others are installed before its runs start.
    expect(projectWanted(mdb.repos, mdb.repos.projects.get(a.id)!)).toEqual(['jq']);
    await expect(lists().edit(owner, { add: [] })).rejects.toThrow(/nothing to add/);
  });

  it('custom entry names are derived from the attribute and never collide', () => {
    expect(customNameFor('ripgrep', new Set())).toBe('ripgrep');
    expect(customNameFor('python3Packages.requests', new Set())).toBe('python3packages-requests');
    expect(customNameFor('gtk+3', new Set(['gtk-3']))).toBe('gtk-3-2');
    expect(customNameFor('_private', new Set())).toBe('private');
  });
});

describe('agent requests and policy (task VM-872)', () => {
  function packages() {
    return new PackageService({ repos: mdb.repos, config, nodes: {} as never });
  }

  it('the agent policy resolves its legacy name per layer: a project packages.agent_policy beats a global tools.agent_policy', () => {
    const p = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    expect(agentPolicy(mdb.repos, null)).toBe('catalog');
    mdb.repos.config.put({ tools: { agent_policy: 'allow' }, packages: { agent_policy: 'ask' } });
    expect(agentPolicy(mdb.repos, null)).toBe('allow');
    mdb.repos.projects.update(p.id, { config_overrides: { packages: { agent_policy: 'ask' } } });
    expect(agentPolicy(mdb.repos, mdb.repos.projects.get(p.id)!)).toBe('ask');
    mdb.repos.projects.update(p.id, { config_overrides: { tools: { agent_policy: 'catalog' } } });
    expect(agentPolicy(mdb.repos, mdb.repos.projects.get(p.id)!)).toBe('catalog');
  });

  it('allowed requests land in tools.project (catalog names where a nix entry has the attribute, else nix:<attr>)', async () => {
    const p = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    mdb.repos.config.put({ packages: { catalog: ['jq', 'ripgrep'] } });
    const run = { kind: 'run' as const, run: 'R1', project: p.id, actor: 'run:R1' };
    const r = await packages().request(run, ['jq', 'ripgrep'], undefined);
    expect(r).toMatchObject({ status: 'installing', project: 'alpha' });
    expect(mdb.repos.projects.get(p.id)?.config_overrides).toEqual({ tools: { project: ['jq', 'ripgrep'] } });
    // Already listed (through tools.project) → nothing changes.
    expect((await packages().request(run, ['jq'], undefined)).status).toBe('listed');
    // tools.agent_policy allow: a non-catalog package is added as nix:<attr>.
    mdb.repos.projects.update(p.id, {
      config_overrides: { tools: { project: ['jq', 'ripgrep'], agent_policy: 'allow' } },
    });
    expect((await packages().request(run, ['hello'], undefined)).status).toBe('installing');
    expect(mdb.repos.projects.get(p.id)?.config_overrides).toMatchObject({
      tools: { project: ['jq', 'ripgrep', 'nix:hello'] },
    });
  });

  it('an approved request adds its packages to tools.project', async () => {
    const p = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    const run = { kind: 'run' as const, run: 'R1', project: p.id, actor: 'run:R1' };
    const svc = packages();
    const r = await svc.request(run, ['hello'], undefined, 'needs it');
    expect(r.status).toBe('pending_approval');
    const item = mdb.repos.inbox.get(r.approval_id!)!;
    expect(item.context).toContain('tools.project');
    expect(item.context).toContain('tools.agent_policy');
    svc.onEvent({
      type: 'inbox.answered',
      data: { ...item, answer: { option: 'approve', by: 'owner' } } as never,
    });
    expect(mdb.repos.projects.get(p.id)?.config_overrides).toEqual({ tools: { project: ['nix:hello'] } });
  });
});

describe('overlapping edits (VM-1293, from the VM-1223 bug hunt)', () => {
  /** A list service whose nixpkgs check waits until the test opens its gate. */
  function gated() {
    const gates: (() => void)[] = [];
    const service = new ToolListService({
      repos: mdb.repos,
      config,
      assertKnown: () => new Promise<void>((resolve) => gates.push(resolve)),
    });
    return { service, gates };
  }

  it('two overlapping project tool adds keep both entries', async () => {
    const p = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    const ctl = { kind: 'controller' as const, project: p.id, actor: `controller:${p.id}` };
    const { service, gates } = gated();
    const a = service.edit(ctl, { project: 'alpha', add: ['nix:python3Packages.requests'] });
    const b = service.edit(ctl, { project: 'alpha', add: ['nix:hello'] });
    await new Promise((r) => setTimeout(r, 0));
    expect(gates).toHaveLength(2);
    gates[0]!();
    await a;
    gates[1]!();
    await b;
    const list = projectTools(mdb.repos, mdb.repos.projects.get(p.id)!)?.project ?? [];
    expect([...list].sort()).toEqual(['nix:hello', 'nix:python3Packages.requests']);
  });

  it('an owner edit of the global list during the check is kept', async () => {
    mdb.repos.config.put({ tools: { preinstall: ['jq'] } });
    const { service, gates } = gated();
    const slow = service.edit(owner, { add: ['nix:hello'] });
    await new Promise((r) => setTimeout(r, 0));
    await service.edit(owner, { add: ['codex'], remove: ['jq'] });
    gates[0]!();
    const view = await slow;
    const preinstall = (mdb.repos.config.get()?.data as { tools: { preinstall: string[] } }).tools.preinstall;
    expect(preinstall).toContain('codex');
    expect(preinstall).not.toContain('jq');
    expect(preinstall.length).toBe(2);
    expect(view.entries.map((e) => e.entry)).toEqual(preinstall);
  });
});
