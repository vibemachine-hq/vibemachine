// Nix packages, master side (SPEC §17.32, task 298): `/packages` lists in config, package_sync jobs converge the
// in-process node, pins, removal, failures → inbox, GC. The node's Nix runner is a fake that plays `nix profile`
// against manifests in the node data dir (the real Nix run is packages/node/test/nix.it.test.ts).
import type { ToolCatalog } from '@vibem/shared';
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeDataDir, type NixRunner } from '@vibem/node';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { loadEnv } from '../src/env.js';
import { createLogger } from '../src/logger.js';
import { startLocalNode } from '../src/nodes/local.js';
import type { NixpkgsSource } from '../src/packages/nixpkgs.js';
import { Redactor } from '../src/redact.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';
import { neutralProbe } from './neutral-probe.js';

const REV = 'c'.repeat(40);
const PIN = 'e'.repeat(40);
const NEXT = 'f'.repeat(40);
/** Channel releases: REV (the cluster's) and NEXT (the channel's newest). */
const RELEASES: Record<string, Record<string, string>> = {
  [REV]: { ripgrep: '15.1.0', jq: '1.8.1', hello: '2.12.3', ffmpeg: '8.1.3', nope2: '1' },
  [NEXT]: { ripgrep: '15.2.0', jq: '1.8.1', hello: '2.13.0' },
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
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

// VM-2124: hang guards, not speed budgets. Each test boots a master and joins a node (~1 s alone) and then waits for
// several syncs, all CPU-bound: on a busy gate (every CPU taken by test workers) a 4 s test took over 15 s.
const HANG_MS = 60_000;

async function until(cond: () => boolean, ms = HANG_MS / 2): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Plays Nix: bootstrap, then `nix profile add|remove` lines of converge scripts against per-profile manifests. */
function fakeNix(store: () => string, failing = new Set<string>()): NixRunner & { scripts: string[] } {
  let gen = 0;
  const scripts: string[] = [];
  const profiles = () => join(store(), 'var', 'vibem', 'profiles');
  const read = async (name: string): Promise<Record<string, object>> => {
    const gl = await readlink(join(profiles(), name)).catch(() => null);
    if (!gl) return {};
    const target = await readlink(join(profiles(), gl));
    const m = JSON.parse(await readFile(join(store(), target.slice('/nix/'.length), 'manifest.json'), 'utf8')) as {
      elements: Record<string, object>;
    };
    return m.elements;
  };
  const write = async (name: string, elements: Record<string, object>) => {
    gen++;
    const hash = String(gen).padStart(32, '0');
    await mkdir(join(store(), 'store', `${hash}-profile`), { recursive: true });
    await writeFile(
      join(store(), 'store', `${hash}-profile`, 'manifest.json'),
      JSON.stringify({ version: 3, elements }),
    );
    await mkdir(profiles(), { recursive: true });
    await symlink(`/nix/store/${hash}-profile`, join(profiles(), `${name}-${gen}-link`));
    await unlink(join(profiles(), name)).catch(() => undefined);
    await symlink(`${name}-${gen}-link`, join(profiles(), name));
  };
  return {
    scripts,
    async run(script) {
      scripts.push(script);
      if (script.includes('--load-db')) {
        await mkdir(join(store(), 'var', 'nix', 'profiles'), { recursive: true });
        await symlink('/nix/store/x-env', join(store(), 'var', 'nix', 'profiles', 'default'));
        return 'nix (Nix) 2.31.2';
      }
      if (script.includes('nix-store --gc')) return '7 store paths deleted, 12.00 MiB freed';
      const out: string[] = [];
      for (const line of script.split('\n')) {
        const rm = /nix profile remove --profile '\/nix\/var\/vibem\/profiles\/([^']+)' '([^']+)'/.exec(line);
        if (rm) {
          const els = await read(rm[1]!);
          delete els[rm[2]!];
          await write(rm[1]!, els);
          out.push(`VIBEM_RM ${rm[1]} ${rm[2]}`);
          continue;
        }
        const add =
          /nix profile add --profile '\/nix\/var\/vibem\/profiles\/([^']+)' 'github:NixOS\/nixpkgs\/([0-9a-f]{40})#([^']+)'/.exec(
            line,
          );
        if (add) {
          const [, name, rev, attr] = add as unknown as [string, string, string, string];
          if (failing.has(attr)) {
            out.push(
              `VIBEM_FAIL ${name} ${attr} error: flake 'github:NixOS/nixpkgs' does not provide attribute '${attr}'`,
            );
            continue;
          }
          const els = await read(name);
          els[attr] = {
            attrPath: `legacyPackages.aarch64-linux.${attr}`,
            originalUrl: `github:NixOS/nixpkgs/${rev}`,
            storePaths: [`/nix/store/${'s'.repeat(32)}-${attr}-1.${gen}`],
          };
          await write(name, els);
          out.push(`VIBEM_ADD ${name} ${attr}`);
        }
      }
      return out.join('\n');
    },
  };
}

async function setup() {
  const tmp = await mkdtemp(join(tmpdir(), 'vibem-pkg-e2e-'));
  const dataDir = new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] });
  await dataDir.init();
  const failing = new Set<string>();
  const nix = fakeNix(() => dataDir.path('nix'), failing);
  const db = memoryDb();
  db.repos.config.put({ packages: { nixpkgs: REV } });
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: join(tmp, 'master') }),
    nixpkgsSource: fakeNixpkgs,
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
  });
  const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  const url = `http://127.0.0.1:${port}`;
  const local = startLocalNode({
    probe: neutralProbe,
    nodes: app.nodes!,
    url,
    name: 'pi',
    dataDir,
    env: {},
    spoolDir: join(tmp, 'spool'),
    nixRunner: nix,
    diskUsage: () =>
      Promise.resolve({
        measured_at: new Date().toISOString(),
        images_mb: 0,
        caches_mb: 0,
        workspaces_mb: 0,
        total_mb: 0,
        runs: {},
      }),
    inventory: () =>
      Promise.resolve({
        collected_at: new Date().toISOString(),
        containers: [],
        images: [],
        volumes: [],
        networks: [],
        truncated: false,
        error: null,
      }),
    initialBackoffMs: 20,
  });
  cleanups.push(async () => {
    local.stop();
    await app.close();
    db.close();
    await rm(tmp, { recursive: true, force: true });
  });
  await until(() => local.agent.state === 'connected');
  const call = async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: object, token = owner) => {
    const res = await fetch(`${url}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  /** Waits until every package job is done; returns the newest. */
  const settled = async () => {
    const jobs = () => [...db.repos.jobs.list({ kind: 'package_sync' }), ...db.repos.jobs.list({ kind: 'package_gc' })];
    await until(() => jobs().length > 0 && jobs().every((j) => ['succeeded', 'failed'].includes(j.status)));
    return jobs().sort((a, b) => (a.id < b.id ? 1 : -1))[0]!;
  };
  return { call, app, db, dataDir, nix, failing, settled, tokens, nodeId: local.node.id };
}

type Overview = {
  wanted: string[];
  nodes: {
    node_name: string;
    state: string;
    bootstrapped: boolean | null;
    installed: { attr: string; revision: string }[];
    missing: string[];
  }[];
};

describe('Nix packages over the master API (task 298)', { timeout: HANG_MS }, () => {
  it('lists converge on the node: shared and project lists, pins, removal; nothing wanted never bootstraps Nix', async () => {
    const t = await setup();
    const empty = (await t.call('GET', '/packages')).body as unknown as Overview;
    expect(empty).toMatchObject({
      scope: 'shared',
      nixpkgs: REV,
      channel: 'nixos-26.05',
      agent_policy: 'catalog',
      wanted: [],
    });
    expect(empty.nodes).toMatchObject([
      { node_name: 'pi', state: 'ok', bootstrapped: false, installed: [], missing: [] },
    ]);
    expect(t.db.repos.jobs.list({ kind: 'package_sync' })).toEqual([]); // nothing wanted: no job on connect

    const added = await t.call('POST', '/packages', { attrs: ['ripgrep', 'jq'] });
    expect(added).toMatchObject({ status: 200, body: { scope: 'shared', wanted: ['ripgrep', 'jq'] } });
    await t.settled();
    const shared = (await t.call('GET', '/packages')).body as unknown as Overview;
    expect(shared.nodes[0]).toMatchObject({ state: 'ok', bootstrapped: true, missing: [] });
    expect(shared.nodes[0]!.installed.map((p) => [p.attr, p.revision])).toEqual([
      ['jq', REV],
      ['ripgrep', REV],
    ]);
    // Audited and undoable like any config change.
    expect(t.db.repos.events.list({ type: 'config.changed' })[0]?.summary).toMatch(/packages\.shared/);

    // A project list goes into the project's profile only.
    const project = t.db.repos.projects.create({ slug: 'demo', name: 'Demo' });
    expect((await t.call('POST', '/packages', { attrs: ['hello'], project: 'demo' })).body).toEqual({
      scope: 'project:demo',
      wanted: ['hello'],
    });
    await t.settled();
    const proj = (await t.call('GET', '/packages?project=demo')).body as unknown as Overview & { project_id: string };
    expect(proj).toMatchObject({ scope: 'project', project_id: project.id, wanted: ['hello'] });
    expect(proj.nodes[0]!.installed.map((p) => p.attr)).toEqual(['hello']);

    // A pin re-installs that package from its commit.
    expect((await t.call('POST', '/packages/pins', { attr: 'ripgrep', revision: PIN })).body).toEqual({
      pins: { ripgrep: PIN },
    });
    await t.settled();
    expect(t.nix.scripts.at(-1)).toContain(`'github:NixOS/nixpkgs/${PIN}#ripgrep'`);
    const pinned = (await t.call('GET', '/packages')).body as unknown as Overview;
    expect(pinned.nodes[0]!.installed.find((p) => p.attr === 'ripgrep')?.revision).toBe(PIN);

    // Removing every shared package empties the profile (forced sync); the project keeps its own.
    await t.call('POST', '/packages/remove', { attrs: ['ripgrep', 'jq'] });
    await t.settled();
    expect(((await t.call('GET', '/packages')).body as unknown as Overview).nodes[0]!.installed).toEqual([]);
    expect(
      ((await t.call('GET', '/packages?project=demo')).body as unknown as Overview).nodes[0]!.installed.map(
        (p) => p.attr,
      ),
    ).toEqual(['hello']);

    // An archived project's profile is emptied by the next sync.
    t.db.repos.projects.update(project.id, { status: 'archived' } as never);
    expect((await t.call('POST', '/packages/sync', {})).status).toBe(202);
    await t.settled();
    expect(
      ((await t.call('GET', `/packages?project=${project.id}`)).body as unknown as Overview).nodes[0]!.installed,
    ).toEqual([]);
  });

  it('a package that fails opens one inbox item; GC runs as a job; bad input is refused', async () => {
    const t = await setup();
    t.failing.add('nope');
    await t.call('POST', '/packages', { attrs: ['nope', 'ripgrep'] });
    const job = await t.settled();
    expect(job.status).toBe('succeeded');
    const items = t.db.repos.inbox.list({ status: 'open' }).filter((i) => i.title.startsWith('Package install failed'));
    expect(items.map((i) => i.title)).toEqual(['Package install failed: nope on pi']);
    expect(items[0]!.context).toContain('does not provide attribute');
    const state = (await t.call('GET', '/packages')).body as unknown as Overview;
    expect(state.nodes[0]).toMatchObject({ state: 'pending', missing: ['nope'] });
    // A retry that fails again does not open a second item.
    await t.call('POST', '/packages/sync', {});
    await t.settled();
    expect(t.db.repos.inbox.list({ status: 'open' }).filter((i) => i.title.startsWith('Package install'))).toHaveLength(
      1,
    );
    expect(items[0]).toMatchObject({ type: 'health', dedup_key: expect.stringMatching(/^package:nope@.+@shared$/) });
    // A sync that installs it resolves the item (VM-166).
    t.failing.delete('nope');
    await t.call('POST', '/packages/sync', {});
    await t.settled();
    expect(t.db.repos.inbox.get(items[0]!.id)).toMatchObject({ status: 'resolved' });

    const gc = await t.call('POST', '/packages/gc', { node: 'pi' });
    expect(gc.status).toBe(202);
    await until(() => t.db.repos.jobs.list({ kind: 'package_gc' }).every((j) => j.status === 'succeeded'));
    expect(t.db.repos.jobs.list({ kind: 'package_gc' })[0]!.result).toMatchObject({ freed_mb: 12, deleted_paths: 7 });

    expect((await t.call('POST', '/packages', { attrs: ["rg'; rm -rf /"] })).status).toBe(400);
    expect((await t.call('POST', '/packages', { attrs: ['rg'], project: 'missing' })).status).toBe(404);
    expect((await t.call('POST', '/packages/pins', { attr: 'rg', revision: 'main' })).status).toBe(400);
  });

  it('a sync that fails as a whole (Nix bootstrap) shows its error until a sync works (VM-3023)', async () => {
    const t = await setup();
    const run = t.nix.run.bind(t.nix);
    t.nix.run = () => Promise.reject(new Error('exit 1: no nixbld'));
    await t.call('POST', '/packages', { attrs: ['ripgrep'] });
    expect((await t.settled()).status).toBe('failed');
    expect(((await t.call('GET', '/packages')).body as unknown as Overview).nodes[0]).toMatchObject({
      state: 'pending',
      bootstrapped: false,
      missing: ['ripgrep'],
      error: expect.stringContaining('Nix bootstrap failed: exit 1: no nixbld'),
    });
    t.nix.run = run;
    await t.call('POST', '/packages/sync', {});
    await t.settled();
    expect(((await t.call('GET', '/packages')).body as unknown as Overview).nodes[0]).toMatchObject({
      state: 'ok',
      missing: [],
      error: null,
    });
  });

  it('search indexes the revision first; unknown attributes are refused; preview diffs; a new revision re-syncs (task 304)', async () => {
    const t = await setup();
    const first = await t.call('GET', '/packages/search?q=rip');
    expect(first.status).toBe(409);
    expect(first.body).toMatchObject({ error: { details: { reason: 'index_building' } } });
    const jobId = (first.body as { error: { details: { job_id: string } } }).error.details.job_id;
    await until(() => t.db.repos.jobs.get(jobId)?.status === 'succeeded');
    const found = await t.call('GET', '/packages/search?q=rip');
    expect(found.body).toEqual({
      revision: REV,
      items: [{ attr: 'ripgrep', version: '15.1.0', description: 'the ripgrep tool' }],
    });
    // With the revision indexed an unknown attribute never reaches a node.
    const unknown = await t.call('POST', '/packages', { attrs: ['nope'] });
    expect(unknown.status).toBe(400);
    expect((unknown.body as { error: { message: string } }).error.message).toMatch(
      /has no package nope \(did you mean nope2\?\)/,
    );

    await t.call('POST', '/packages', { attrs: ['ripgrep', 'hello', 'ffmpeg'] });
    t.db.repos.projects.create({ slug: 'demo', name: 'Demo' });
    await t.call('POST', '/packages', { attrs: ['jq', 'hello'], project: 'demo' });
    await t.call('POST', '/packages/pins', { attr: 'ffmpeg', revision: PIN });
    await t.settled();
    const preview = await t.call('POST', '/packages/nixpkgs/preview', {});
    expect(preview.status).toBe(202);
    const pid = (preview.body as { job_id: string }).job_id;
    await until(() => ['succeeded', 'failed'].includes(t.db.repos.jobs.get(pid)!.status));
    expect(t.db.repos.jobs.get(pid)!.result).toEqual({
      channel: 'nixos-26.05',
      from: REV,
      to: NEXT,
      changes: [
        { attr: 'hello', from: '2.12.3', to: '2.13.0', scopes: ['shared', 'project:demo'] },
        { attr: 'ripgrep', from: '15.1.0', to: '15.2.0', scopes: ['shared'] },
      ],
      unchanged: 1, // jq; ffmpeg is pinned
    });

    const moved = await t.call('POST', '/packages/nixpkgs', { revision: NEXT });
    expect(moved.body).toEqual({ nixpkgs: NEXT, previous: REV });
    await t.settled();
    expect(t.nix.scripts.at(-1)).toContain(`'github:NixOS/nixpkgs/${NEXT}#ripgrep'`);
    expect(t.nix.scripts.at(-1)).not.toContain(`${NEXT}#ffmpeg`); // pinned
    expect((await t.call('POST', '/packages/nixpkgs', { revision: 'main' })).status).toBe(400);
  });

  it('agents request packages: catalog ones install at once, others after the owner approves; rejected stays out (task 305)', async () => {
    const t = await setup();
    const project = t.db.repos.projects.create({ slug: 'demo', name: 'Demo' });
    const task = t.db.repos.tasks.create({ project_id: project.id, title: 'Render the video' } as never);
    const run = t.db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      task_ids: [task.id],
    } as never);
    t.db.repos.runs.update(run.id, { status: 'running', node_id: t.nodeId } as never);
    const runToken = t.tokens.create({ scope: `run:${run.id}` }).secret;
    const state = async (attrs: string, approval?: string) =>
      (
        await t.call(
          'GET',
          `/packages/requests/state?attrs=${attrs}${approval ? `&approval=${approval}` : ''}`,
          undefined,
          runToken,
        )
      ).body as { state: string; missing: string[] };

    // jq is in the default packages.catalog: added to the project's list at once (policy catalog).
    const jq = await t.call('POST', '/packages/requests', { attrs: ['jq'] }, runToken);
    expect(jq.body).toEqual({ status: 'installing', project: 'demo', attrs: ['jq'], approval_id: null });
    await t.settled();
    expect(await state('jq')).toEqual({ state: 'installed', missing: [], error: null });
    expect(t.db.repos.events.list({ type: 'config.changed' })[0]?.actor).toBe(`run:${run.id}`);

    // hello is not: an approval item for the owner, nothing installed yet.
    const hello = await t.call('POST', '/packages/requests', { attrs: ['hello'], reason: 'greeting tests' }, runToken);
    expect(hello.body).toMatchObject({ status: 'pending_approval', attrs: ['hello'] });
    const approvalId = (hello.body as { approval_id: string }).approval_id;
    const item = t.db.repos.inbox.get(approvalId)!;
    expect(item).toMatchObject({
      type: 'approval',
      gate: 'package_install',
      title: 'Install hello for demo',
      run_id: run.id,
      task_ids: [task.id],
      status: 'open',
    });
    expect(item.context).toContain('Reason: greeting tests');
    // Asking again does not open a second item.
    expect((await t.call('POST', '/packages/requests', { attrs: ['hello'] }, runToken)).body).toMatchObject({
      approval_id: approvalId,
    });
    expect(await state('hello', approvalId)).toMatchObject({ state: 'pending_approval' });

    // The owner approves: hello joins the project list and the node installs it; the run's wait ends.
    expect((await t.call('POST', `/inbox/${approvalId}/answer`, { option: 'approve' })).status).toBe(200);
    await t.settled();
    expect(((await t.call('GET', '/packages?project=demo')).body as unknown as Overview).wanted).toEqual([
      'jq',
      'hello',
    ]);
    expect(await state('hello', approvalId)).toEqual({ state: 'installed', missing: [], error: null });

    // A rejected request changes nothing.
    const cowsay = await t.call('POST', '/packages/requests', { attrs: ['cowsay'] }, runToken);
    const ffId = (cowsay.body as { approval_id: string }).approval_id;
    const rej = await t.call('POST', `/inbox/${ffId}/answer`, { option: 'reject', text: 'too big' });
    expect(rej.status, JSON.stringify(rej.body)).toBe(200);
    expect(await state('cowsay', ffId)).toMatchObject({ state: 'rejected', error: 'too big' });
    expect(((await t.call('GET', '/packages?project=demo')).body as unknown as Overview).wanted).toEqual([
      'jq',
      'hello',
    ]);

    // Policy allow: anything goes in; an owner request never asks.
    expect((await t.call('PATCH', '/projects/demo/config', { packages: { agent_policy: 'allow' } })).status).toBe(200);
    expect((await t.call('POST', '/packages/requests', { attrs: ['cowsay'] }, runToken)).body).toMatchObject({
      status: 'installing',
    });
    expect((await t.call('POST', '/packages/requests', { attrs: ['ripgrep'], project: 'demo' })).body).toMatchObject({
      status: 'installing',
    });
    expect((await t.call('POST', '/packages/requests', { attrs: ['ripgrep'] }, runToken)).body).toMatchObject({
      status: 'listed',
    });
  });

  // Task 306 (security session 25): gated approvals and security policy config are owner-only (SPEC §5 gates, §17.32).
  it('a project controller cannot approve a package_install request nor lift the policy (task 306)', async () => {
    const t = await setup();
    const project = t.db.repos.projects.create({ slug: 'demo', name: 'Demo' });
    const run = t.db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    } as never);
    t.db.repos.runs.update(run.id, { status: 'running', node_id: t.nodeId } as never);
    const runToken = t.tokens.create({ scope: `run:${run.id}` }).secret;
    const controller = t.tokens.create({ scope: `controller:${project.id}` }).secret;
    const asked = await t.call('POST', '/packages/requests', { attrs: ['hello'] }, runToken);
    const approvalId = (asked.body as { approval_id: string }).approval_id;
    expect(approvalId).toBeTruthy();
    // The run itself cannot answer (already enforced).
    expect((await t.call('POST', `/inbox/${approvalId}/answer`, { option: 'approve' }, runToken)).status).toBe(403);
    // The project controller must not be able to approve either.
    const byController = await t.call('POST', `/inbox/${approvalId}/answer`, { option: 'approve' }, controller);
    expect(byController.status).toBe(403);
    expect(((await t.call('GET', '/packages?project=demo')).body as unknown as Overview).wanted).toEqual([]);
    // Nor can it open the door through config: agent_policy, gates, network, run_as are the owner's.
    for (const patch of [
      { packages: { agent_policy: 'allow' } },
      { gates: [] },
      { run_as: { dev: 'root' } },
      { network: { dev: { policy: 'full' } } },
    ]) {
      const res = await t.call('PATCH', '/projects/demo/config', patch, controller);
      expect(res.status, JSON.stringify(patch)).toBe(403);
    }
    // Other keys stay the controller's.
    expect((await t.call('PATCH', '/projects/demo/config', { stall: { limit: 4 } }, controller)).status).toBe(200);
    // The item is still open: the owner approves and the package is added.
    expect((await t.call('POST', `/inbox/${approvalId}/answer`, { option: 'approve' })).status).toBe(200);
    await t.settled();
    expect(((await t.call('GET', '/packages?project=demo')).body as unknown as Overview).wanted).toEqual(['hello']);
  });

  it('the tool catalog: nix entries of tools.preinstall join the shared profile (minus node exclusions); custom entries (task 296)', async () => {
    const t = await setup();
    const catalog = (await t.call('GET', '/tools/catalog')).body as {
      tools: { name: string; source: string; package: string; category: string; recommended: boolean }[];
    };
    expect(catalog.tools.find((e) => e.name === 'ripgrep')).toMatchObject({
      source: 'nix',
      package: 'ripgrep',
      category: 'search',
      recommended: true,
    });
    expect(catalog.tools.find((e) => e.name === 'mcp-context7')).toMatchObject({ source: 'mcp', package: 'context7' });
    expect(catalog.tools.find((e) => e.name === 'claude')).toMatchObject({ source: 'tool', category: 'agent' });

    // A custom entry, selected for preinstall next to a seed one: both land in the node's shared profile.
    const added = await t.call('POST', '/tools/catalog/custom', {
      name: 'cowsay',
      attr: 'cowsay',
      description: 'Talking cow',
      smoke: 'cowsay hi',
    });
    expect(added.status).toBe(200);
    expect(
      (await t.call('POST', '/tools/catalog/custom', { name: 'ripgrep', attr: 'x', description: 'x' })).status,
    ).toBe(409);
    // Replacing an entry keeps nothing that is left out (VM-2844).
    const cow = { name: 'cowsay', attr: 'cowsay', description: 'Cow' };
    const replaced = (await t.call('POST', '/tools/catalog/custom', cow)).body as unknown as ToolCatalog;
    expect(replaced.tools.find((e) => e.name === 'cowsay')).toMatchObject({ description: 'Cow', smoke: null });
    await t.call('PATCH', '/config', { tools: { preinstall: ['jq', 'cowsay'] } });
    await t.settled();
    const shared = (await t.call('GET', '/packages')).body as unknown as Overview;
    expect(shared.wanted).toEqual(['jq', 'cowsay']);
    expect(shared.nodes[0]!.installed.map((p) => p.attr).sort()).toEqual(['cowsay', 'jq']);

    // Excluded on this node: dropped from its profile; removing the custom entry drops it from the list.
    await t.call('PATCH', '/config', { tools: { exclude: { pi: ['jq'] } } });
    await t.settled();
    expect(t.nix.scripts.at(-1)).toMatch(/nix profile remove .*'jq'/);
    const removed = await t.call('DELETE', '/tools/catalog/custom/cowsay');
    expect(removed.status).toBe(200);
    expect((removed.body as { preinstall: string[] }).preinstall).toEqual(['jq']);
    expect((await t.call('DELETE', '/tools/catalog/custom/cowsay')).status).toBe(404);
  });
});
