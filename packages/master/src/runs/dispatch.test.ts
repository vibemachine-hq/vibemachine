// Node run dispatch (task 268): run.start payload, run.status/run.exit reports, run token in the session env.
import { randomBytes } from 'node:crypto';
import { PromptService } from '../prompts/service.js';
import { GitReadProxy, READ_PROXY_USER } from '../git/read-proxy.js';
import type { NodeRunStartMessage, Project, Run } from '@vibem/shared';
import { editedMessage, editedMessageOf, ExtensionRegistry, Redactor, RUN_MODES } from '@vibem/shared';
import { FakeIntegrationAdapter } from '@vibem/shared/testing';
import { IntegrationMcpProxy } from '../integrations/mcp-proxy.js';
import { IntegrationOpsService } from '../integrations/ops.js';
import { IntegrationService } from '../integrations/service.js';
import { InlineSecrets, SecretVault } from '../secrets/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { FakeGitProvider, GitProviderError } from '../git/index.js';
import { HttpError } from '../errors.js';
import { seedMcpCatalog } from '../mcp/catalog.js';
import { SkillService } from '../skills/service.js';
import { DeviceService } from '../nodes/devices.js';
import { TaskService } from '../tasks/service.js';
import { isLimitKept } from './limit-resume.js';
import {
  controllerShareKey,
  dockerInRunBudget,
  LIMIT_KEEP_AFTER_S,
  NodeRunDispatcher,
  runGitTokenNames,
  SECRET_RETIRE_MS,
  sleepAfterMinutes,
  warnBefore,
} from './dispatch.js';
import { measuredMemory } from './memory-stats.js';
import { RunLogService } from './run-log.js';
import { RunService } from './service.js';

let mdb: MasterDatabase;
let events: EventBus;
let tokens: TokenService;
let project: Project;
let sent: { node: string; run: NodeRunStartMessage['run'] }[];
let stops: string[];
let dispatcher: NodeRunDispatcher;
let runs: RunService;
let nodeId: string;
const redactor = new Redactor();

beforeEach(() => {
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  tokens = new TokenService({ repos: mdb.repos });
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  mdb.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: 'http://git/a.git',
  } as never);
  nodeId = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never).id;
  sent = [];
  stops = [];
  runs = new RunService({ db: mdb, repos: mdb.repos, events });
  dispatcher = new NodeRunDispatcher({
    repos: mdb.repos,
    nodes: {
      startRun: (node, run) => {
        sent.push({ node, run });
        return Promise.resolve();
      },
      stopRun: (_node, runId, reason, _kill, keep) => {
        stops.push(`${runId}:${reason}${keep ? ' (kept)' : ''}`);
        return Promise.resolve(true);
      },
    },
    runs,
    tokens,
    events,
    redactor,
  });
});
afterEach(() => mdb.close());

const mkRun = (extra: Partial<Run> = {}) =>
  mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'claude-opus-5-5',
    effort: 'medium',
    node_id: nodeId,
    ...extra,
  } as never) as Run;

describe('NodeRunDispatcher', () => {
  it('sends run.start with config, repos, branch, account and prompt (no secrets); run → starting', async () => {
    const acc = mdb.repos.accounts.create({ provider: 'codex', name: 'codex-pi', kind: 'subscription' });
    const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Add a README' } as never);
    const run = mkRun({ account_id: acc.id, task_ids: [task.id], as_root: true } as never);
    await dispatcher.start(run);
    expect(sent).toHaveLength(1);
    const msg = sent[0]!.run;
    expect(sent[0]!.node).toBe(nodeId);
    expect(msg).toMatchObject({
      id: run.id,
      project_slug: 'alpha',
      mode: 'dev',
      as_root: true,
      branch: `vibem/run-${run.id}`,
      max_run_minutes: 120,
      resources: { mem_limit_mb: 3072, cpus: 2, pids: 4096, disk_gb: 20 },
      network: { policy: 'full' },
      account: { id: acc.id, node_login: true },
      resume_session: null,
    });
    expect(msg.repos).toEqual([
      expect.objectContaining({ name: 'workspace', role: 'workspace', remote: 'http://git/a.git' }),
    ]);
    expect(msg.prompt).toContain(`## Your task: ${task.key} — Add a README`);
    // Task VM-84: the checkpoint-handoff rule and the run's deadline (limit 120 min, margin 30 min).
    expect(msg.prompt).toContain('Keep the handoff current: after every commit and before every long');
    expect(msg.prompt).toMatch(/Time limit: 120 min — this run ends at \d{4}-\d\d-\d\dT\d\d:\d\dZ/);
    expect(msg.prompt).toContain('Take no new task with less than 30 min left');
    expect(mdb.repos.events.list({ type: 'run.context' })[0]?.data).toMatchObject({ dropped: [] });
    // No token value; the permissions summary names the capability group `tokens (…)` (VM-902).
    expect(JSON.stringify({ ...msg, context: undefined })).not.toMatch(/vbm_|token(?!s \()/i);
    // What the run's role may do, ask for and may not do, from its stamp (VM-902).
    expect(msg.prompt).toContain('## Your permissions (Dev runs)');
    expect(msg.prompt).toContain(`vibem permissions show --run ${run.id}`);
    expect(msg.prompt).toMatch(
      /- May: tasks \(read, create, create_bulk, note, edit, [^\n]*git \(clone, fetch, commit, push_own\)/,
    );
    expect(msg.prompt).toMatch(/- May not: [^\n]*secrets \(read_value, write\); tokens \(manage\)/);
    expect(msg.prompt.indexOf('## Your permissions')).toBeLessThan(msg.prompt.indexOf('## Run context'));
    expect(mdb.repos.runs.get(run.id)?.status).toBe('starting');
    // Docker runs send no runtime (older nodes); host runs say so (task 467).
    expect(msg.runtime).toBeUndefined();
    await dispatcher.start(mkRun({ runtime: 'host' } as never));
    expect(sent[1]!.run.runtime).toBe('host');
  });

  it('does not send full-access when the run does not have it enabled', async () => {
    mdb.repos.nodes.update(nodeId, { settings: { 'runtime.allow_full_access': true } } as never);
    await dispatcher.start(mkRun({ full_access: false } as never));
    expect(sent[0]!.run).not.toHaveProperty('full_access');
  });

  it("Docker runs carry the master's run image (VIBEM_RUN_IMAGE, task VM-298); host runs and unset send none", async () => {
    await dispatcher.start(mkRun());
    expect(sent[0]!.run.master_image).toBeUndefined();
    const opts = (dispatcher as unknown as { opts: ConstructorParameters<typeof NodeRunDispatcher>[0] }).opts;
    const d = new NodeRunDispatcher({ ...opts, masterRunImage: 'vibemachine-run:prod-abc' });
    await d.start(mkRun());
    expect(sent[1]!.run.master_image).toBe('vibemachine-run:prod-abc');
    await d.start(mkRun({ runtime: 'host' } as never));
    expect(sent[2]!.run.master_image).toBeUndefined();
  });

  it('asks the node for worktree context: the task terms and budgets; 0 budgets send none (task 164)', async () => {
    const task = mdb.repos.tasks.create({
      project_id: project.id,
      title: 'Cart totals include tax',
      description: 'Fix `computeTotals` in cart_service.',
    } as never);
    await dispatcher.start(mkRun({ task_ids: [task.id] } as never));
    expect(sent[0]!.run.context).toEqual({
      terms: ['computeTotals', 'cart_service', 'cart', 'include', 'totals'],
      repo_map_tokens: 1500,
      code_search_tokens: 1000,
    });
    mdb.repos.projects.update(project.id, {
      config_overrides: { context: { repo_map_tokens: 0, code_search_tokens: 0 } },
    } as never);
    await dispatcher.start(mkRun({ task_ids: [task.id] } as never));
    expect(sent[1]!.run.context).toBeUndefined();
  });

  it('passes the devices the task requires and locks exclusive ones until run.exit (task 519)', async () => {
    const devices = new DeviceService({ repos: mdb.repos, runActive: () => true });
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: {
        startRun: (node, run) => (sent.push({ node, run }), Promise.resolve()),
        stopRun: () => Promise.resolve(true),
      },
      runs,
      tokens,
      devices,
    });
    const dev = mdb.repos.devices.create({
      node_id: nodeId,
      kind: 'serial',
      match: { vendor: '10c4', product: 'ea60', serial: 'X1' },
      label: 'esp32',
      name: 'CP2102',
      dev_path: '/dev/ttyUSB0',
      connected: true,
      expose: true,
      exclusive: true,
      allowed_projects: [project.id],
    });
    const task = mdb.repos.tasks.create({
      project_id: project.id,
      title: 'Flash the board',
      requirements: { devices: ['esp32'] },
    } as never);
    const run = mkRun({ task_ids: [task.id] } as never);
    await d.start(run);
    expect(sent[0]!.run.devices).toEqual([{ path: '/dev/ttyUSB0', kind: 'serial', label: 'esp32', protect: 'none' }]);
    expect(mdb.repos.devices.get(dev.id)!.lock_run_id).toBe(run.id);
    // A second run of the same need cannot start while the first holds the device.
    await expect(d.start(mkRun({ task_ids: [task.id] } as never))).rejects.toThrow(/in use by run/);
    d.onExit(nodeId, {
      type: 'run.exit',
      run_id: run.id,
      outcome: 'succeeded',
      reason: '',
      exit_code: 0,
      oom: false,
      killed: false,
      at: '2026-11-28T17:00:00.000Z',
    } as never);
    expect(mdb.repos.devices.get(dev.id)!.lock_run_id).toBeNull();
    // Runs without device needs send none.
    await d.start(mkRun());
    expect(sent.at(-1)!.run.devices).toBeUndefined();
  });

  it('run.start carries the GPUs the run asked for; shared ones count the run until run.exit (VM-271)', async () => {
    const devices = new DeviceService({ repos: mdb.repos, runActive: () => true });
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: {
        startRun: (node, run) => (sent.push({ node, run }), Promise.resolve()),
        stopRun: () => Promise.resolve(true),
      },
      runs,
      tokens,
      devices,
    });
    const g = mdb.repos.devices.create({
      node_id: nodeId,
      kind: 'gpu',
      match: { vendor: '1002', product: '7480', path: '0000:03:00.0' },
      name: 'AMD 0x7480',
      dev_path: '/dev/dri/renderD128',
      connected: true,
      expose: true,
      all_projects: true,
      gpu: { vendor: 'amd', model: 'RX 7600', vram_mb: 8176, driver: 'amdgpu', index: 0, unavailable: null },
    });
    mdb.repos.devices.update(g.id, { share: 'shared', max_shared_runs: 2 });
    const run = mkRun({ resources: { gpu: { count: 1, vendor: 'amd' } } } as never);
    await d.start(run);
    expect(sent.at(-1)!.run.devices).toEqual([
      { path: '/dev/dri/renderD128', kind: 'gpu', label: 'gpu0', protect: 'none', gpu: { vendor: 'amd', index: 0 } },
    ]);
    expect(mdb.repos.devices.get(g.id)!.shared_run_ids).toEqual([run.id]);
    // The run page shows which GPUs it got (task VM-273).
    expect(mdb.repos.runs.get(run.id)!.stamps.gpus).toEqual([
      { label: 'gpu0', vendor: 'amd', index: 0, path: '/dev/dri/renderD128' },
    ]);
    // Too much VRAM asked: the start is refused with the reason.
    await expect(d.start(mkRun({ resources: { gpu: { count: 1, min_vram_mb: 16000 } } } as never))).rejects.toThrow(
      /no GPU for the run on .*too little VRAM/,
    );
    d.onExit(nodeId, {
      type: 'run.exit',
      run_id: run.id,
      outcome: 'succeeded',
      reason: '',
      exit_code: 0,
      oom: false,
      killed: false,
      at: '2026-11-28T17:00:00.000Z',
    } as never);
    expect(mdb.repos.devices.get(g.id)!.shared_run_ids).toEqual([]);
  });

  it('stamps what the host runtime could not enforce (VM-2167: macOS host runs)', () => {
    const run = mkRun({ status: 'starting' } as never);
    dispatcher.onStatus(nodeId, {
      type: 'run.status',
      run_id: run.id,
      status: 'running',
      at: '2026-11-25T18:00:00.000Z',
      image: 'host',
      isolation_gaps: ['memory limit 4096 MB not enforced (no cgroups on macOS)'],
    });
    expect(mdb.repos.runs.get(run.id)?.stamps).toMatchObject({
      image: 'host',
      isolation_gaps: ['memory limit 4096 MB not enforced (no cgroups on macOS)'],
    });
  });

  it('records the worktree context the node added as a run.context event (task 164)', () => {
    const run = mkRun({ status: 'starting' } as never);
    dispatcher.onStatus(nodeId, {
      type: 'run.status',
      run_id: run.id,
      status: 'running',
      at: '2026-11-25T18:00:00.000Z',
      image: null,
      context: [
        { name: 'repo_map', tokens: 800, items: 1 },
        { name: 'code_search', tokens: 300, items: 4, truncated: true },
      ],
    });
    const ev = mdb.repos.events.list({ type: 'run.context' }).find((e) => e.actor === `node:${nodeId}`);
    expect(ev?.summary).toBe('worktree context added: ~1100 tokens (repo_map ~800, code_search ~300)');
    expect(ev?.data).toMatchObject({ worktree: true, tokens: 1100, sections: [{ name: 'repo_map', ids: [] }, {}] });
  });

  it('the workspace step with fetched repos becomes run.repos_fetched (VM-772); without them nothing', () => {
    const run = mkRun({ status: 'starting' } as never);
    const step = { type: 'run.step' as const, run_id: run.id, step: 'workspace' as const, state: 'ok' as const };
    dispatcher.onStep(nodeId, { ...step, at: '2026-12-05T10:00:00.000Z' });
    expect(mdb.repos.events.list({ type: 'run.repos_fetched' })).toEqual([]);
    const fetched = [
      { repo: 'uad', branch: 'main', before: 'a'.repeat(40), after: 'b'.repeat(40), new_commits: 6 },
      { repo: 'notes', branch: 'main', before: null, after: 'c'.repeat(40), new_commits: null },
    ];
    dispatcher.onStep('other-node', { ...step, at: '2026-12-05T10:00:01.000Z', fetched });
    expect(mdb.repos.events.list({ type: 'run.repos_fetched' })).toEqual([]);
    dispatcher.onStep(nodeId, { ...step, at: '2026-12-05T10:00:02.000Z', fetched });
    const [ev] = mdb.repos.events.list({ type: 'run.repos_fetched' });
    expect(ev).toMatchObject({ run_id: run.id, project_id: run.project_id, actor: `node:${nodeId}` });
    expect(ev!.summary).toMatch(/fetched uad, notes \(6 new commits\)$/);
    expect(ev!.data).toEqual({ workshop: false, repos: fetched });
  });

  it('the node mounts a node left out are marked in the stamps, and unmarked when it has them again (VM-3074)', () => {
    const mount = (n: string) => ({ source: `/srv/${n}`, target: `/data/${n}`, mode: 'ro' as const });
    const run = mkRun({ status: 'starting', stamps: { node_mounts: [mount('a'), mount('b')] } } as never);
    const placement = (mounts_skipped?: { source: string; target: string; problem: string }[]) => {
      dispatcher.onStep(nodeId, {
        type: 'run.step',
        run_id: run.id,
        step: 'placement',
        state: 'info',
        at: '2026-12-27T10:00:00.000Z',
        ...(mounts_skipped ? { mounts_skipped } : {}),
      });
      return mdb.repos.runs.get(run.id)!.stamps.node_mounts;
    };
    const marked = [mount('a'), { ...mount('b'), skipped: 'missing' }];
    expect(placement([{ source: '/srv/b', target: '/data/b', problem: 'missing' }])).toEqual(marked);
    expect(placement()).toEqual(marked);
    expect(placement([])).toEqual([mount('a'), mount('b')]);
  });

  it('the prompt carries the prompt-builder harness of the project (task 142)', async () => {
    mdb.repos.projects.update(project.id, {
      config_overrides: { prompt_builder: { dev: { forbid: ['docker'] } } },
    } as never);
    // The project's rules (VM-1735).
    mdb.repos.prompts.put({ project_id: project.id, name: 'rules', body: 'Use pnpm.', author: 'owner' } as never);
    await dispatcher.start(mkRun());
    const prompt = sent[0]!.run.prompt;
    expect(prompt).toMatch(/^# Development run\n/);
    expect(prompt).toContain('- start Docker containers');
    expect(prompt).toContain('## Additional instructions (project)\nUse pnpm.');
  });

  it("the run commits as the project's git.identity, the default without an override (VM-1337)", async () => {
    await dispatcher.start(mkRun());
    expect(sent[0]!.run.git_identity).toEqual({ name: 'VibeMachine agent', email: 'agent@vibemachine.invalid' });
    mdb.repos.projects.update(project.id, {
      config_overrides: { git: { identity: { name: 'Shop Bot', email: 'bot@shop.example' } } },
    } as never);
    const next = mkRun();
    await dispatcher.start(next);
    expect(sent.at(-1)!.run.git_identity).toEqual({ name: 'Shop Bot', email: 'bot@shop.example' });
  });

  it('forbidding the network narrows full egress to the allowlist (task 309)', async () => {
    mdb.repos.projects.update(project.id, {
      config_overrides: { prompt_builder: { dev: { forbid: ['network'] } } },
    } as never);
    await dispatcher.start(mkRun());
    expect(sent[0]!.run.network.policy).toBe('allowlist');
    expect(sent[0]!.run.network.allow).toContain('registry.npmjs.org');
  });

  it('docker_in_run reaches the node only when the owner enabled it (task 97)', async () => {
    await dispatcher.start(mkRun());
    expect(sent[0]!.run.docker_in_run).toBeUndefined();
    mdb.repos.projects.update(project.id, {
      config_overrides: { docker_in_run: { enabled: true, mem_limit_mb: 1024 } },
    } as never);
    await dispatcher.start(mkRun());
    expect(sent[1]!.run.docker_in_run).toEqual({ mem_limit_mb: 1024 });
    // A runbook's test services (VM-860) raise the budget and the per-container pids cap.
    await dispatcher.start(
      mkRun({
        resources: {
          limits: { cpus: 2, memory_mb: 3072, pids: 4096, disk_gb: 20 },
          requests: { cpus: 1, memory_mb: 8192, pids: 5120, disk_gb: 20 },
          services: { cpus: 0, memory_mb: 6144, pids: 4096 },
        },
      } as never),
    );
    expect(sent[2]!.run.docker_in_run).toEqual({ mem_limit_mb: 6144, max_pids: 4096 });
  });

  it('Docker-in-run budget of reserved test services (VM-860)', () => {
    expect(dockerInRunBudget(2048, undefined)).toEqual({ mem_limit_mb: 2048 });
    expect(dockerInRunBudget(2048, { memory_mb: 512, pids: 256 })).toEqual({ mem_limit_mb: 2048 });
    expect(dockerInRunBudget(2048, { memory_mb: 4096.5, pids: 4096 })).toEqual({ mem_limit_mb: 4097, max_pids: 4096 });
  });

  it('needs: config tools.require plus the tools of enabled browser MCPs of the mode (task 288)', async () => {
    seedMcpCatalog(mdb.repos);
    await dispatcher.start(mkRun()); // dev: context7 needs no node tool
    expect(sent[0]!.run.needs).toBeUndefined();
    // context7 (npm, task 257) is installed on the node; gitea only with a gitea provider (task 327, see below).
    expect(sent[0]!.run.mcp_installs).toEqual([
      {
        name: 'context7',
        command: 'context7-mcp',
        install: { kind: 'npx', package: '@upstash/context7-mcp', version: '4.8.0' },
      },
    ]);
    await dispatcher.start(mkRun({ mode: 'test' } as never)); // test: playwright MCP → Chromium of playwright
    expect(sent[1]!.run.needs).toEqual(['playwright']);
    expect(sent[1]!.run.mcp_installs?.map((m) => m.name)).toEqual(['playwright']);
    mdb.repos.projects.update(project.id, {
      config_overrides: { tools: { require: ['codex', 'claude'] }, mcp: { dev: ['chrome-devtools'] } },
    } as never);
    await dispatcher.start(mkRun());
    expect(sent[2]!.run.needs).toEqual(['codex', 'playwright']); // the provider itself is not a need
    expect(sent[2]!.run.mcp_installs?.map((m) => m.name)).toEqual(['chrome-devtools']);
    mdb.repos.mcpCatalog.update('chrome-devtools', { enabled: false });
    await dispatcher.start(mkRun());
    expect(sent[3]!.run.needs).toEqual(['codex']);
    expect(sent[3]!.run.mcp_installs).toBeUndefined();
  });

  it("needs and mcp_installs: a project tool list's npm tools and MCP servers, like tools.require (VM-896)", async () => {
    seedMcpCatalog(mdb.repos);
    mdb.repos.projects.update(project.id, {
      config_overrides: {
        mcp: { dev: [] },
        tools: { require: ['lighthouse'], project: ['axe', 'mcp-chrome-devtools', 'jq', 'nix:hello', 'claude'] },
      },
    } as never);
    await dispatcher.start(mkRun());
    // tool entries and tools.require (its alias) are needs; the listed chrome-devtools MCP needs Playwright's
    // Chromium; nix entries come with the profile; the provider is never a need.
    expect(sent[0]!.run.needs).toEqual(['axe', 'lighthouse', 'playwright']);
    // The listed MCP server is installed although mcp.dev does not configure it for the session.
    expect(sent[0]!.run.mcp_installs?.map((m) => m.name)).toEqual(['chrome-devtools']);
    expect(sent[0]!.run.mcp_servers).toBeUndefined();
    // Listed and configured: installed once. Disabled in the catalog: not installed.
    mdb.repos.projects.update(project.id, {
      config_overrides: { mcp: { dev: ['chrome-devtools'] }, tools: { project: ['mcp-chrome-devtools'] } },
    } as never);
    await dispatcher.start(mkRun());
    expect(sent[1]!.run.mcp_installs?.map((m) => m.name)).toEqual(['chrome-devtools']);
    mdb.repos.mcpCatalog.update('chrome-devtools', { enabled: false });
    await dispatcher.start(mkRun());
    expect(sent[2]!.run.mcp_installs).toBeUndefined();
    expect(sent[2]!.run.needs).toBeUndefined();
  });

  it('mcp_servers: the effective mcp.<mode> entries for the provider, references kept (task 292)', async () => {
    seedMcpCatalog(mdb.repos);
    await dispatcher.start(mkRun());
    const servers = sent[0]!.run.mcp_servers!;
    // No gitea provider here: the gitea MCP server (it needs VIBEM_GITEA_URL) is left out (task 327).
    expect(servers.map((s) => s.name)).toEqual(['context7']);
    await dispatcher.start(mkRun({ mode: 'test' } as never));
    expect(sent[1]!.run.mcp_servers?.map((s) => s.name)).toContain('playwright');
    mdb.repos.projects.update(project.id, { config_overrides: { mcp: { dev: [] } } } as never);
    await dispatcher.start(mkRun());
    expect(sent[2]!.run.mcp_servers).toBeUndefined();
  });

  it('MCP for agents: integration servers of the mode travel in run.start, without the credential (VM-821)', async () => {
    const vault = new SecretVault({ repos: mdb.repos, key: Buffer.alloc(32, 4), redactor });
    const integrations = new IntegrationService({
      repos: mdb.repos,
      registry: new ExtensionRegistry().register('adapter', new FakeIntegrationAdapter('fakehub', ['git'])),
      vault,
      inline: new InlineSecrets(vault, events),
      events,
    });
    const ops = new IntegrationOpsService({ integrations, repos: mdb.repos });
    const proxy = new IntegrationMcpProxy({ integrations, ops, repos: mdb.repos });
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: {
        startRun: (node, run) => (sent.push({ node, run }), Promise.resolve()),
        stopRun: () => Promise.resolve(true),
      },
      runs,
      tokens,
      events,
      redactor,
      integrationMcp: proxy,
    });
    const credential = 'fake-dispatch-credential-9876';
    integrations.create(
      {
        name: 'hub',
        provider: 'fakehub',
        url: 'https://hub.example.com',
        auth: { method: 'token', secret: { value: credential } },
        allowed_projects: [project.id],
        mcp: { enabled: true, server: { transport: 'http', url: 'https://mcp.example.com/mcp' }, modes: ['dev'] },
      },
      'owner',
    );
    await d.start(mkRun());
    const server = sent[0]!.run.mcp_servers?.find((s) => s.name === 'integration-hub');
    expect(server).toMatchObject({ transport: 'http', headers: { Authorization: 'Bearer ${VIBEM_TOKEN}' } });
    expect(server!.url).toMatch(/^\$\{VIBEM_API\}\/api\/v1\/integrations\/[0-9A-Z]{26}\/mcp$/);
    expect(JSON.stringify(sent[0]!.run)).not.toContain(credential);
    await d.start(mkRun({ mode: 'test' } as never));
    expect(sent[1]!.run.mcp_servers?.map((s) => s.name) ?? []).not.toContain('integration-hub');
    integrations.patch('hub', { mcp: { enabled: false } }, undefined, 'owner');
    await d.start(mkRun());
    expect(sent[2]!.run.mcp_servers?.map((s) => s.name) ?? []).not.toContain('integration-hub');
  });

  it("skills: the mode's effective skills travel in run.start (task 145)", async () => {
    const withSkills = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: {
        startRun: (node, run) => (sent.push({ node, run }), Promise.resolve()),
        stopRun: () => Promise.resolve(true),
      },
      runs,
      tokens,
      events,
      redactor,
      skills: new SkillService({ repos: mdb.repos }),
    });
    await withSkills.start(mkRun());
    expect(sent[0]!.run.skills?.map((s) => s.name)).toEqual(['vibem-protocol', 'ui-testing']);
    expect(sent[0]!.run.skills?.[0]!.content).toMatch(/^---\nname: vibem-protocol/);
    mdb.repos.projects.update(project.id, { config_overrides: { skills: { dev: [] } } } as never);
    await withSkills.start(mkRun());
    expect(sent[1]!.run.skills).toBeUndefined();
  });

  it('vibem-mcp: off for work runs by default, with the mode allowlist when enabled (task 350)', async () => {
    seedMcpCatalog(mdb.repos);
    await dispatcher.start(mkRun());
    expect(sent[0]!.run.mcp_servers?.map((s) => s.name)).not.toContain('vibem');
    mdb.repos.projects.update(project.id, {
      config_overrides: { mcp: { dev: ['vibem'] }, vibem_mcp: { tools: { dev: ['tasks', 'get_run'] } } },
    } as never);
    await dispatcher.start(mkRun());
    expect(sent[1]!.run.mcp_servers).toEqual([
      expect.objectContaining({
        name: 'vibem',
        transport: 'stdio',
        command: 'vibem-mcp',
        env: { VIBEM_API: '${VIBEM_API}', VIBEM_TOKEN: '${VIBEM_TOKEN}', VIBEM_MCP_TOOLS: 'tasks,get_run' },
      }),
    ]);
    // Part of the session CLI bundle: nothing to install on the node.
    expect(sent[1]!.run.mcp_installs).toBeUndefined();
  });

  it('dev runs get the e2e guard below verification full (VM-1031, VM-1602)', () => {
    const env = (r: Run) => dispatcher.sessionEnv({ id: r.id, project_id: project.id, node_id: nodeId });
    const level = (verification: string | undefined) =>
      mdb.repos.projects.update(project.id, {
        config_overrides: verification ? { prompt_builder: { dev: { verification } } } : {},
      } as never);
    expect(env(mkRun()).VIBEM_E2E_GUARD).toBe('1'); // default: targeted
    expect(env(mkRun({ mode: 'test' } as never)).VIBEM_E2E_GUARD).toBeUndefined();
    expect(env(mkRun({ mode: 'merge' } as never)).VIBEM_E2E_GUARD).toBeUndefined();
    level('minimal');
    expect(env(mkRun()).VIBEM_E2E_GUARD).toBe('1');
    level('targeted');
    expect(env(mkRun()).VIBEM_E2E_GUARD).toBe('1');
    level('full');
    expect(env(mkRun()).VIBEM_E2E_GUARD).toBeUndefined();
    // A stored pre-v2 `allow_e2e: true` reads as `full` (the strongest setting of the layer).
    mdb.repos.projects.update(project.id, {
      config_overrides: { prompt_builder: { dev: { allow_e2e: true } } },
    } as never);
    expect(env(mkRun()).VIBEM_E2E_GUARD).toBeUndefined();
    level(undefined);
  });

  it('a work run that ends itself after its context warning ends succeeded "context limit" (VM-1679)', () => {
    const exit = { type: 'run.exit' as const, exit_code: 0, oom: false, killed: false, at: '2026-11-25T18:05:00.000Z' };
    const warned = mkRun({ status: 'running' } as never);
    mdb.repos.runs.update(warned.id, {
      stamps: {
        ...warned.stamps,
        context_warn: { tokens: 310_000, threshold: 300_000, window: 1_000_000, at: '2026-11-25T18:04:00.000Z' },
      },
    });
    dispatcher.onExit(nodeId, { ...exit, run_id: warned.id, outcome: 'succeeded', reason: 'agent finished' });
    expect(mdb.repos.runs.get(warned.id)).toMatchObject({ status: 'succeeded', reason: 'context limit' });
    // A failure keeps its own reason; a run without the warning too.
    const failed = mkRun({ status: 'running' } as never);
    mdb.repos.runs.update(failed.id, {
      stamps: { ...failed.stamps, context_warn: { tokens: 1, threshold: 1, window: null, at: exit.at } },
    });
    dispatcher.onExit(nodeId, { ...exit, run_id: failed.id, outcome: 'failed', reason: 'exit 1' });
    expect(mdb.repos.runs.get(failed.id)).toMatchObject({ status: 'failed', reason: 'exit 1' });
    const plain = mkRun({ status: 'running' } as never);
    dispatcher.onExit(nodeId, { ...exit, run_id: plain.id, outcome: 'succeeded', reason: 'agent finished' });
    expect(mdb.repos.runs.get(plain.id)?.reason).toBe('agent finished');
  });

  it('a run that ends itself after "Finish and stop" ends succeeded "finished on request" (VM-1713)', () => {
    const exit = { type: 'run.exit' as const, exit_code: 0, oom: false, killed: false, at: '2026-11-25T18:05:00.000Z' };
    const asked = mkRun({ status: 'running' } as never);
    const finish_request = {
      actor: 'owner',
      reason: 'requested by owner',
      task_key: 'VM-1',
      at: '2026-11-25T18:00:00.000Z',
      until: '2026-11-25T18:30:00.000Z',
    };
    mdb.repos.runs.update(asked.id, { stamps: { ...asked.stamps, finish_request } });
    dispatcher.onExit(nodeId, { ...exit, run_id: asked.id, outcome: 'succeeded', reason: 'agent finished' });
    expect(mdb.repos.runs.get(asked.id)).toMatchObject({ status: 'succeeded', reason: 'finished on request' });
    // A failure keeps its own reason.
    const failed = mkRun({ status: 'running' } as never);
    mdb.repos.runs.update(failed.id, { stamps: { ...failed.stamps, finish_request } });
    dispatcher.onExit(nodeId, { ...exit, run_id: failed.id, outcome: 'failed', reason: 'exit 1' });
    expect(mdb.repos.runs.get(failed.id)).toMatchObject({ status: 'failed', reason: 'exit 1' });
  });

  it('applies run.status and run.exit from the run node only; exit revokes the run tokens', () => {
    const run = mkRun({ status: 'starting' } as never);
    dispatcher.onStatus('other-node', {
      type: 'run.status',
      run_id: run.id,
      status: 'running',
      at: '2026-11-25T18:00:00.000Z',
      image: null,
    });
    expect(mdb.repos.runs.get(run.id)?.status).toBe('starting');
    dispatcher.onStatus(nodeId, {
      type: 'run.status',
      run_id: run.id,
      status: 'running',
      at: '2026-11-25T18:00:00.000Z',
      image: 'vibemachine-run:dev',
    });
    expect(mdb.repos.runs.get(run.id)).toMatchObject({ status: 'running', started_at: '2026-11-25T18:00:00.000Z' });
    expect(mdb.repos.events.list({ type: 'run.started' })).toHaveLength(1);

    const env = dispatcher.sessionEnv({ id: run.id, project_id: project.id, node_id: nodeId });
    expect(env).toMatchObject({ VIBEM_RUN_ID: run.id, VIBEM_NODE: nodeId, VIBEM_PROJECT: 'alpha' });
    expect(tokens.resolve(env.VIBEM_TOKEN)?.grant).toEqual({ kind: 'run', run: run.id, project: project.id });
    expect(redactor.redactString(`t=${env.VIBEM_TOKEN}`)).not.toContain(env.VIBEM_TOKEN);
    // A restarted node re-adopting the session (VM-1661): no new token, and the session's own stays valid.
    const adopted = dispatcher.sessionEnv({ id: run.id, project_id: project.id, node_id: nodeId, adopt: true });
    expect(adopted).toMatchObject({ VIBEM_RUN_ID: run.id, VIBEM_NODE: nodeId, VIBEM_PROJECT: 'alpha' });
    expect(adopted.VIBEM_TOKEN).toBeUndefined();
    expect(tokens.resolve(env.VIBEM_TOKEN)?.grant).toEqual({ kind: 'run', run: run.id, project: project.id });

    const exit = {
      type: 'run.exit' as const,
      run_id: run.id,
      exit_code: 0,
      oom: false,
      killed: false,
      at: '2026-11-25T18:05:00.000Z',
    };
    // An older node reports no peak: the run keeps null (task VM-441).
    expect(mdb.repos.runs.get(run.id)?.resources_used).toBeNull();
    dispatcher.onExit(nodeId, {
      ...exit,
      outcome: 'succeeded',
      reason: 'agent finished',
      peak_memory_mb: 3900.5,
      limit_mb: 4096,
      // Pids (VM-758): stored with the memory.
      pids_peak: 912,
      pids_limit: 4096,
      pids_refused: 0,
    });
    expect(mdb.repos.runs.get(run.id)).toMatchObject({
      status: 'succeeded',
      reason: 'agent finished',
      resources_used: {
        peak_memory_mb: 3900.5,
        limit_mb: 4096,
        oom: false,
        pids_peak: 912,
        pids_limit: 4096,
        pids_refused: 0,
      },
    });
    expect(tokens.resolve(env.VIBEM_TOKEN)).toBeUndefined();
    // A late duplicate exit changes nothing.
    dispatcher.onExit(nodeId, { ...exit, outcome: 'failed', reason: 'dup' });
    expect(mdb.repos.runs.get(run.id)?.status).toBe('succeeded');
    expect(mdb.repos.events.list({ type: 'run.ended' })).toHaveLength(1);
  });

  it('a controller/chat session keeps its highest peak and any OOM over idle/resume segments (VM-974)', () => {
    const ctl = mkRun({ mode: 'controller', status: 'running' } as never);
    const seg = (peak: number, oom = false, outcome: 'idle' | 'stopped' = 'idle') => {
      mdb.repos.runs.update(ctl.id, { status: 'running' } as never);
      dispatcher.onExit(nodeId, {
        type: 'run.exit',
        run_id: ctl.id,
        outcome,
        reason: 'idle',
        exit_code: 0,
        oom,
        killed: false,
        at: '2026-12-06T10:00:00.000Z',
        peak_memory_mb: peak,
        limit_mb: 3072,
      });
      return mdb.repos.runs.get(ctl.id)!.resources_used;
    };
    expect(seg(900)).toMatchObject({ peak_memory_mb: 900, oom: false });
    expect(seg(1400, true)).toMatchObject({ peak_memory_mb: 1400, oom: true });
    // A lighter later segment keeps the highest peak and the OOM.
    expect(seg(300)).toMatchObject({ peak_memory_mb: 1400, oom: true, limit_mb: 3072 });
  });

  it('a push the node refused for a huge file or core dump raises one inbox item and notes the handoff (VM-675)', async () => {
    const created = mdb.repos.tasks.create({ project_id: project.id, title: 'work' } as never);
    const task = mdb.repos.tasks.update(created.id, { handoff: 'done: x' })!;
    const run = mkRun({ status: 'running', task_ids: [task.id] } as never);
    const refusal =
      'workspace: push refused: commit 0123456789ab adds core.38601 (core dump name, 2300.0 MB) — files over 50 MB and ' +
      'core dumps are never pushed.';
    dispatcher.onExit(nodeId, {
      type: 'run.exit',
      run_id: run.id,
      exit_code: 0,
      oom: false,
      killed: false,
      at: '2026-11-25T18:05:00.000Z',
      outcome: 'succeeded',
      reason: 'agent finished',
      git_errors: [refusal],
    });
    const items = mdb.repos.inbox.list({ type: 'health' }).filter((i) => i.dedup_key === `push-refused:${run.id}`);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ project_id: project.id, run_id: run.id, task_ids: [task.id], status: 'open' });
    expect(items[0]!.context).toContain('core.38601');
    expect(items[0]!.context).toContain('0123456789ab');
    expect(mdb.repos.tasks.get(task.id)?.handoff).toMatch(
      /^done: x\n\nPush refused by the node \(huge file or core dump\):\n- workspace: push refused: commit 0123456789ab adds core\.38601/,
    );
    expect(mdb.repos.runs.get(run.id)?.reason).toContain('push refused');

    // Push on demand reports it per repo: same item (one per run), other git errors raise nothing.
    const other = mkRun({ status: 'running' } as never);
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: {
        startRun: () => Promise.resolve(),
        stopRun: () => Promise.resolve(true),
        runPush: () =>
          Promise.resolve([
            { repo: 'workspace', branch: 'b', status: 'error', sha: null, commits: 1, error: refusal.slice(11) },
            { repo: 'lib', branch: 'b', status: 'error', sha: null, commits: 1, error: 'remote: rejected' },
          ]),
      },
      runs,
      tokens,
      events,
    });
    await d.push(other);
    await d.push(other);
    const second = mdb.repos.inbox.list({ type: 'health' }).filter((i) => i.dedup_key === `push-refused:${other.id}`);
    expect(second).toHaveLength(1);
    expect(second[0]!.context).toContain('- workspace: push refused');
    expect(second[0]!.context).not.toContain('remote: rejected');
  });

  it('a push refused for Git LFS files says so, not "huge file" (VM-2410)', () => {
    const run = mkRun({ status: 'running' } as never);
    dispatcher.onExit(nodeId, {
      type: 'run.exit',
      run_id: run.id,
      exit_code: 0,
      oom: false,
      killed: false,
      at: '2026-11-25T18:05:00.000Z',
      outcome: 'succeeded',
      reason: 'agent finished',
      git_errors: ['workspace: push refused: the contents of model.bin (Git LFS) are not on the remote: no git-lfs.'],
    });
    const [item] = mdb.repos.inbox.list({ type: 'health' }).filter((i) => i.dedup_key === `push-refused:${run.id}`);
    expect(item!.title).toMatch(/refused: its Git LFS files are not on the remote$/);
    expect(item!.context).toContain('model.bin (Git LFS)');
    expect(item!.context).not.toContain('huge');
  });

  it('path guard (VM-112): a research run that changed paths outside write_paths is refused, never merged', () => {
    const merged: Run[] = [];
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
      runs,
      tokens,
      events,
      merges: {
        afterRun: (run) => {
          merged.push(run);
          return Promise.resolve([]);
        },
      },
    });
    const exit = { type: 'run.exit' as const, exit_code: 0, oom: false, killed: false, at: '2026-12-01T00:00:00.000Z' };
    const pushed = (id: string, changed?: Record<string, string[]>) => ({
      ...exit,
      run_id: id,
      outcome: 'succeeded' as const,
      reason: 'done',
      branches: { workspace: `vibem/run-${id}` },
      commits: [{ repo: 'workspace', sha: 'abc', message: 'docs' }],
      ...(changed ? { changed_paths: changed } : {}),
    });
    // Docs-only: merged as usual.
    const ok = mkRun({ mode: 'research', status: 'running' } as never);
    d.onExit(nodeId, pushed(ok.id, { workspace: ['docs/proposals/VM-1-queues.md'] }));
    expect(merged.map((r) => r.id)).toEqual([ok.id]);
    expect(mdb.repos.runs.get(ok.id)?.status).toBe('succeeded');
    // A code change: failed with the paths, no merge, a run.path_guard event.
    const bad = mkRun({ mode: 'research', status: 'running' } as never);
    d.onExit(nodeId, pushed(bad.id, { workspace: ['docs/research/a.md', 'packages/master/src/app.ts'] }));
    expect(merged.map((r) => r.id)).toEqual([ok.id]);
    expect(mdb.repos.runs.get(bad.id)).toMatchObject({ status: 'failed' });
    expect(mdb.repos.runs.get(bad.id)?.reason).toMatch(
      /^research run refused: it may only change docs\/proposals\/\*\*, docs\/research\/\*\*; it changed workspace:packages\/master\/src\/app.ts/,
    );
    expect(mdb.repos.events.list({ type: 'run.path_guard' })[0]).toMatchObject({
      run_id: bad.id,
      data: { outside: ['workspace:packages/master/src/app.ts'], unlisted: [] },
    });
    // Unverifiable (the node could not list the changed paths): refused as well.
    const blind = mkRun({ mode: 'research', status: 'running' } as never);
    d.onExit(nodeId, pushed(blind.id));
    expect(mdb.repos.runs.get(blind.id)?.reason).toMatch(/changed paths of workspace unknown/);
    expect(merged).toHaveLength(1);
    // Dev runs are not guarded.
    const dev = mkRun({ status: 'running' } as never);
    d.onExit(nodeId, pushed(dev.id, { workspace: ['packages/master/src/app.ts'] }));
    expect(merged.map((r) => r.id)).toEqual([ok.id, dev.id]);
    // Design runs (VM-521) may change docs/design/ only.
    const design = mkRun({ mode: 'design', status: 'running' } as never);
    d.onExit(nodeId, pushed(design.id, { workspace: ['docs/design/proposals/VM-9/index.html'] }));
    expect(merged.map((r) => r.id)).toEqual([ok.id, dev.id, design.id]);
    const coder = mkRun({ mode: 'design', status: 'running' } as never);
    d.onExit(nodeId, pushed(coder.id, { workspace: ['docs/design/a.html', 'packages/web/src/App.tsx'] }));
    expect(merged).toHaveLength(3);
    expect(mdb.repos.runs.get(coder.id)?.reason).toMatch(
      /^design run refused: it may only change docs\/design\/\*\*; it changed workspace:packages\/web\/src\/App.tsx/,
    );
    // A dev run of research work (VM-1839): its first task's kind decides; guarded like a research run.
    const question = mdb.repos.tasks.create({
      project_id: project.id,
      title: 'Compare queues',
      type: 'research',
    } as never);
    const researching = mkRun({ status: 'running', task_ids: [question.id] } as never);
    d.onExit(nodeId, pushed(researching.id, { workspace: ['docs/research/q.md', 'packages/master/src/app.ts'] }));
    expect(merged).toHaveLength(3);
    expect(mdb.repos.runs.get(researching.id)?.reason).toMatch(
      /^dev run of research work refused: it may only change docs\/proposals\/\*\*, docs\/research\/\*\*; it changed workspace:packages\/master\/src\/app.ts/,
    );
    expect(mdb.repos.events.list({ type: 'run.path_guard' }).find((e) => e.run_id === researching.id)).toMatchObject({
      data: { mode: 'dev', kind: 'research' },
    });
    const inside = mkRun({ status: 'running', task_ids: [question.id] } as never);
    d.onExit(nodeId, pushed(inside.id, { workspace: ['docs/research/q.md'] }));
    expect(merged.map((r) => r.id)).toContain(inside.id);
    // A dev run whose first task is a feature is not guarded, whatever it holds later.
    const feature = mdb.repos.tasks.create({ project_id: project.id, title: 'Build it' } as never);
    const building = mkRun({ status: 'running', task_ids: [feature.id, question.id] } as never);
    d.onExit(nodeId, pushed(building.id, { workspace: ['packages/master/src/app.ts'] }));
    expect(merged.map((r) => r.id)).toContain(building.id);
  });

  it("a dev run's research or design task brings that kind's rules into the prompt (VM-1839)", async () => {
    const research = mdb.repos.tasks.create({
      project_id: project.id,
      title: 'Compare queues',
      type: 'research',
    } as never);
    await dispatcher.start(mkRun({ task_ids: [research.id] } as never));
    const prompt = sent[0]!.run.prompt;
    expect(prompt).toContain('# Development run');
    expect(prompt).toContain('# Research work\nYour task is a research task: this dev run follows the research rules');
    expect(prompt).toContain('Write only under `docs/proposals/**`, `docs/research/**`.');
    expect(prompt).not.toContain("This run works beside the project's dev and test runs.");
    expect(prompt.indexOf('# Research work')).toBeLessThan(prompt.indexOf(`## Your task: ${research.key}`));
    const design = mdb.repos.tasks.create({ project_id: project.id, title: 'Draw it', type: 'design' } as never);
    await dispatcher.start(mkRun({ task_ids: [design.id] } as never));
    expect(sent[1]!.run.prompt).toContain('# Design work');
    expect(sent[1]!.run.prompt).toContain('Write only under `docs/design/**`.');
    // Other dev work: the dev harness alone.
    const feature = mdb.repos.tasks.create({ project_id: project.id, title: 'Build it' } as never);
    await dispatcher.start(mkRun({ task_ids: [feature.id] } as never));
    expect(sent[2]!.run.prompt).not.toMatch(/# (Research|Design) work/);
  });

  it('run.exit with pushed branches hands the ended run to the merge; merge runs get the merge rules (task 52)', async () => {
    const merged: Run[] = [];
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
      runs,
      tokens,
      events,
      merges: {
        afterRun: (run) => {
          merged.push(run);
          return Promise.resolve([]);
        },
      },
    });
    const at = '2026-11-26T10:00:00.000Z';
    const exit = { type: 'run.exit' as const, exit_code: 0, oom: false, killed: false, at };
    const quiet = mkRun({ status: 'running' } as never);
    d.onExit(nodeId, { ...exit, run_id: quiet.id, outcome: 'succeeded', reason: 'nothing to commit' });
    expect(merged).toEqual([]);
    const run = mkRun({ status: 'running' } as never);
    d.onExit(nodeId, {
      ...exit,
      run_id: run.id,
      outcome: 'succeeded',
      reason: 'done',
      branches: { workspace: `vibem/run-${run.id}` },
      commits: [{ repo: 'workspace', sha: 'abc', message: 'feat' }],
    });
    expect(merged.map((r) => [r.id, r.status])).toEqual([[run.id, 'succeeded']]);
    expect(mdb.repos.events.list({ type: 'run.lane_warning' })).toHaveLength(0);

    // A lane run that changed paths outside its lane gets a warning (task 475); inside paths do not count.
    const lane = mdb.repos.lanes.create({
      project_id: project.id,
      name: 'Web',
      task_ids: [],
      filter: null,
      owned_paths: ['web/**'],
      justification: 'disjoint',
      created_by: 'owner',
    });
    const laneRun = mkRun({ status: 'running' } as never);
    mdb.repos.runs.update(laneRun.id, { lane_id: lane.id });
    d.onExit(nodeId, {
      ...exit,
      run_id: laneRun.id,
      outcome: 'succeeded',
      reason: 'done',
      branches: { workspace: `vibem/run-${laneRun.id}` },
      commits: [{ repo: 'workspace', sha: 'def', message: 'feat' }],
      changed_paths: { workspace: ['web/a.ts', 'docs/SPEC.md', 'package.json'] },
    });
    const [warning] = mdb.repos.events.list({ type: 'run.lane_warning' });
    expect(warning).toMatchObject({
      run_id: laneRun.id,
      summary: 'run changed 2 paths outside lane A: workspace:docs/SPEC.md, workspace:package.json',
      data: { lane: 'A', outside: ['workspace:docs/SPEC.md', 'workspace:package.json'] },
    });

    // A merge run follows the project's merge rules (agent-editable prompt).
    mdb.repos.prompts.put({
      project_id: project.id,
      name: 'merge-rules',
      body: '# Merge rules\n- keep both\n',
      author: 'x',
    });
    const mergeRun = mkRun({ mode: 'merge' } as never);
    let prompt = '';
    const d2 = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: {
        startRun: (_n, r) => {
          prompt = r.prompt;
          return Promise.resolve();
        },
        stopRun: () => Promise.resolve(true),
      },
      runs,
      tokens,
      events,
    });
    await d2.start(mergeRun);
    expect(prompt).toContain('# Merge rules\n- keep both');
    expect(prompt).toContain('`vibem next`');

    // A research run gets the seeded research prompt, and the owner's edit of it (VM-262).
    const seeded = new PromptService({ db: mdb });
    seeded.seedHarness();
    await d2.start(mkRun({ mode: 'research' } as never));
    expect(prompt).toContain('# Research run');
    mdb.repos.prompts.put({
      project_id: null,
      name: 'research',
      body: '# Research run\nOwner-edited steps.',
      author: 'owner',
    });
    await d2.start(mkRun({ mode: 'research' } as never));
    expect(prompt).toContain('Owner-edited steps.');
    expect(prompt).not.toContain('## Proposal format');
    // A design run gets the seeded design prompt (VM-521).
    await d2.start(mkRun({ mode: 'design' } as never));
    expect(prompt).toContain('# Design run');
    expect(prompt).toContain('docs/design/proposals/<KEY>/');
  });

  it('a merge run starts its merge task when dispatched; the run reviews it without a task start (VM-195)', async () => {
    const tasks = new TaskService({ db: mdb, events });
    const merge = tasks.create(
      project.id,
      { title: 'Merge vibem/run-X into main (workspace)', type: 'merge', priority: 0 } as never,
      { kind: 'controller', actor: 'system' },
    );
    expect(merge.status).toBe('ready');
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
      runs,
      tokens,
      events,
      nextTask: (projectId, mode, runId) => tasks.next(projectId, mode, { runId }),
      startTask: (task, run) =>
        tasks.act(task, 'start', { kind: 'run', actor: `run:${run.id}`, runId: run.id, mode: run.mode }),
    });
    const mergeRun = mkRun({ mode: 'merge' } as never);
    await d.start(mergeRun);
    expect(mdb.repos.tasks.get(merge.id)!.status).toBe('in_progress');
    expect(mdb.repos.runs.get(mergeRun.id)!.task_ids).toEqual([merge.id]);
    // No other merge run gets it; the run's own `vibem next` still does, and its review works.
    expect(tasks.next(project.id, 'merge').task).toBeNull();
    expect(tasks.next(project.id, 'merge', { runId: mergeRun.id }).task?.id).toBe(merge.id);
    const who = { kind: 'run', actor: `run:${mergeRun.id}`, runId: mergeRun.id, mode: 'merge' } as const;
    expect(tasks.act(mdb.repos.tasks.get(merge.id)!, 'review', who).status).toBe('review');
    // A dev run's first task is started at dispatch too while the work cycle has room (VM-1606): the queued run holds
    // its slot. Without room it stays ready (the run's `vibem next` answers cycle_full).
    const devTask = tasks.create(project.id, { title: 'dev work' } as never, { kind: 'controller', actor: 'system' });
    const devRun = mkRun();
    await d.start(devRun);
    expect(mdb.repos.tasks.get(devTask.id)!.status).toBe('in_progress');
    expect(mdb.repos.runs.get(devRun.id)!.task_ids).toEqual([devTask.id]);
    // The agent's own `task start` of it is a no-op for the run that holds it.
    const devWho = { kind: 'run', actor: `run:${devRun.id}`, runId: devRun.id, mode: 'dev' } as const;
    expect(tasks.act(mdb.repos.tasks.get(devTask.id)!, 'start', devWho).status).toBe('in_progress');
    // An explicit assignment must be started before the session boots as well (VM-2021).
    const assigned = tasks.create(project.id, { title: 'assigned' } as never, { kind: 'controller', actor: 'system' });
    const dedicated = mkRun({ task_ids: [assigned.id] });
    await d.start(dedicated);
    expect(mdb.repos.tasks.get(assigned.id)?.status).toBe('in_progress');
    expect(tasks.next(project.id, 'dev', { runId: mkRun().id }).task).toBeNull();
    // The direct-mode dev phase closes after `cycle.max_hours` while review work waits (VM-1785/VM-1786; `cycle.size`
    // is retired): a later dev run's first task then stays ready.
    tasks.act(mdb.repos.tasks.get(devTask.id)!, 'review', devWho);
    mdb.repos.runs.update(devRun.id, { started_at: new Date(Date.now() - 3 * 3_600_000).toISOString() } as never);
    mdb.repos.projects.update(project.id, {
      config_overrides: { workflow: { mode: 'direct' }, cycle: { max_hours: 2 } },
    } as never);
    const later = tasks.create(project.id, { title: 'more dev work' } as never, {
      kind: 'controller',
      actor: 'system',
    });
    await d.start(mkRun());
    expect(mdb.repos.tasks.get(later.id)!.status).toBe('ready');
  });

  it('a dev run on a task whose design was approved gets the design in its prompt (VM-218)', async () => {
    const tasks = new TaskService({ db: mdb, events });
    const owner = { kind: 'owner', actor: 'owner' } as const;
    const page = tasks.create(project.id, { title: 'Registry usage page' } as never, owner);
    const design = tasks.create(
      project.id,
      { title: 'Design the registry usage page', type: 'design', for_task_id: page.key } as never,
      owner,
    );
    const designRun = mkRun({ mode: 'design' } as never);
    const who = { kind: 'run', actor: `run:${designRun.id}`, runId: designRun.id, mode: 'design' } as const;
    tasks.act(design, 'start', who);
    for (const name of ['usage-1280.png', 'usage-390.png']) {
      mdb.repos.artifacts.create({
        project_id: project.id,
        run_id: designRun.id,
        task_ids: [design.id],
        kind: 'screenshot',
        name,
        mime: 'image/png',
        size: 10,
        sha256: 'x',
        store_ref: name,
        created_by: who.actor,
        expires_at: '2027-01-01T00:00:00.000Z',
      });
    }
    tasks.act(mdb.repos.tasks.get(design.id)!, 'review', who);
    tasks.act(mdb.repos.tasks.get(design.id)!, 'done', owner, 'Design approved');
    let prompt = '';
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: {
        startRun: (_n, r) => {
          prompt = r.prompt;
          return Promise.resolve();
        },
        stopRun: () => Promise.resolve(true),
      },
      runs,
      tokens,
      events,
      nextTask: (projectId, mode, runId) => tasks.next(projectId, mode, { runId }),
    });
    await d.start(mkRun());
    const section = prompt.slice(prompt.indexOf('## Your task:')).split('\n\n## ')[0]!;
    // Artifact ids are random: the snapshot names them by file.
    const masked = mdb.repos.artifacts
      .list({ project_id: project.id })
      .reduce((text, a) => text.replaceAll(a.id, `<id of ${a.name}>`), section);
    expect(masked).toMatchSnapshot();
    expect(section).toContain(
      `- ${design.key} Design the registry usage page: \`docs/design/proposals/${design.key}/\``,
    );
  });

  it('one merge run claims every ready merge task and its prompt lists them with branches and shared files (VM-327)', async () => {
    const tasks = new TaskService({ db: mdb, events });
    const sys = { kind: 'controller', actor: 'system' } as const;
    const mk = (run: string, files: string[]) =>
      tasks.create(
        project.id,
        {
          title: `Merge vibem/run-${run} into main (workspace)`,
          type: 'merge',
          priority: 0,
          description: `Run ${run} pushed it.\n\nFiles the branch changes (the conflicts are among them):\n${files.map((f) => `- ${f}`).join('\n')}\n\nThe branch is already in your session repo.`,
        } as never,
        sys,
      );
    const [a, b, c] = [mk('A', ['web/app.ts', 'docs/x.md']), mk('B', ['web/app.ts']), mk('C', ['node/n.ts'])];
    let prompt = '';
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: {
        startRun: (_n, r) => {
          prompt = r.prompt;
          return Promise.resolve();
        },
        stopRun: () => Promise.resolve(true),
      },
      runs,
      tokens,
      events,
      nextTask: (projectId, mode, runId) => tasks.next(projectId, mode, { runId }),
      startTask: (task, run) =>
        tasks.act(task, 'start', { kind: 'run', actor: `run:${run.id}`, runId: run.id, mode: run.mode }),
    });
    const mergeRun = mkRun({ mode: 'merge' } as never);
    await d.start(mergeRun);
    for (const t of [a, b, c]) expect(mdb.repos.tasks.get(t.id)!.status).toBe('in_progress');
    expect([...mdb.repos.runs.get(mergeRun.id)!.task_ids].sort()).toEqual([a.id, b.id, c.id].sort());
    expect(prompt).toContain('## Merge these too — every pending branch, in one pass (2 more, 3 in all)');
    expect(prompt).toContain(`- ${b.key} — Merge vibem/run-B into main (workspace)`);
    expect(prompt).toContain('git diff --stat origin/main...origin/vibem/run-C');
    expect(prompt).toContain(`- workspace:web/app.ts — ${a.key}, ${b.key}`);
    expect(prompt).not.toContain('workspace:node/n.ts —');
    expect(prompt).toMatch(/Plan first/);
    // Nothing is left for a second merge run; a merge task filed during the run is offered to this run.
    expect(tasks.next(project.id, 'merge').task?.id).toBeUndefined();
    const late = mk('D', ['lib/l.ts']);
    expect(tasks.next(project.id, 'merge', { runId: mergeRun.id }).task?.id).toBeDefined();
    expect(tasks.next(project.id, 'merge').task?.id).toBe(late.id);
  });

  it('the merge batch is capped by prompt_builder.merge.max_tasks (VM-327)', async () => {
    mdb.repos.config.put({ prompt_builder: { merge: { max_tasks: 2 } } } as never);
    const tasks = new TaskService({ db: mdb, events });
    const sys = { kind: 'controller', actor: 'system' } as const;
    for (const r of ['A', 'B', 'C'])
      tasks.create(project.id, { title: `Merge vibem/run-${r} into main (workspace)`, type: 'merge' } as never, sys);
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
      runs,
      tokens,
      events,
      nextTask: (projectId, mode, runId) => tasks.next(projectId, mode, { runId }),
      startTask: (task, run) =>
        tasks.act(task, 'start', { kind: 'run', actor: `run:${run.id}`, runId: run.id, mode: run.mode }),
    });
    const mergeRun = mkRun({ mode: 'merge' } as never);
    await d.start(mergeRun);
    expect(mdb.repos.runs.get(mergeRun.id)!.task_ids).toHaveLength(2);
    expect(mdb.repos.tasks.list(project.id, { status: 'ready' }).filter((t) => t.type === 'merge')).toHaveLength(1);
  });

  it('keeps the stop reason of the owner when the node reports stopped', async () => {
    const run = mkRun({ status: 'running' } as never);
    runs.setDispatcher(dispatcher);
    await runs.stop(run, 'owner');
    expect(stops).toEqual([`${run.id}:stopped by owner`]);
    dispatcher.onExit(nodeId, {
      type: 'run.exit',
      run_id: run.id,
      outcome: 'stopped',
      reason: 'interrupted',
      exit_code: 130,
      oom: false,
      killed: false,
      at: '2026-11-25T18:05:00.000Z',
    });
    expect(mdb.repos.runs.get(run.id)).toMatchObject({ status: 'stopped', reason: 'stopped by owner' });
  });

  it('a session that ends by itself keeps its own reason, whatever reason it stored before (VM-1424)', () => {
    // A chat carrying an earlier stop's reason with no stop pending (a stop that went to an idle session, then a
    // resume): its own end is not "stopped by owner".
    const chat = mkRun({ status: 'running', mode: 'chat', reason: 'stopped by owner' } as never);
    const exit = (run: Run, outcome: 'stopped' | 'succeeded', reason: string) =>
      dispatcher.onExit(nodeId, {
        type: 'run.exit',
        run_id: run.id,
        outcome,
        reason,
        exit_code: 0,
        oom: false,
        killed: false,
        at: '2026-11-25T18:05:00.000Z',
      });
    exit(chat, 'stopped', 'timed out after 60 min');
    expect(mdb.repos.runs.get(chat.id)).toMatchObject({ status: 'stopped', reason: 'timed out after 60 min' });
    const done = mkRun({ status: 'running', mode: 'chat', reason: 'idle for 30m' } as never);
    exit(done, 'succeeded', '');
    expect(mdb.repos.runs.get(done.id)).toMatchObject({ status: 'succeeded', reason: 'the session ended by itself' });
  });

  it('only a pending stop names who stopped it: owner, controller, global controller (VM-1424)', async () => {
    runs.setDispatcher(dispatcher);
    const byWhom = async (actor: string) => {
      const run = mkRun({ status: 'running', mode: 'chat' } as never);
      await runs.stop(run, actor);
      dispatcher.onExit(nodeId, {
        type: 'run.exit',
        run_id: run.id,
        outcome: 'stopped',
        reason: 'interrupted',
        exit_code: 130,
        oom: false,
        killed: false,
        at: '2026-11-25T18:05:00.000Z',
      });
      return mdb.repos.runs.get(run.id)!.reason;
    };
    expect(await byWhom('owner')).toBe('stopped by owner');
    expect(await byWhom(`controller:${project.id}`)).toBe('stopped by project controller');
    expect(await byWhom('controller:global')).toBe('stopped by Controller');
  });

  it('a pending stop survives a master restart; a stop without request or node reason is named (VM-1456)', async () => {
    runs.setDispatcher(dispatcher);
    const exit = (run: Run, reason: string) =>
      dispatcher.onExit(nodeId, {
        type: 'run.exit',
        run_id: run.id,
        outcome: 'stopped',
        reason,
        exit_code: 130,
        oom: false,
        killed: false,
        at: '2026-11-25T18:05:00.000Z',
      });
    const run = mkRun({ status: 'running', mode: 'chat' } as never);
    await runs.stop(run, 'owner');
    // The request is stored on the run, outside the API shape.
    expect(mdb.repos.runs.stopRequest(run.id)).toBe('stopped by owner');
    expect(mdb.repos.runs.get(run.id)).not.toHaveProperty('stop_requested');
    // A fresh master (new RunService and dispatcher on the same database) receives the exit.
    const restarted = new RunService({ db: mdb, repos: mdb.repos, events });
    const fresh = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
      runs: restarted,
      tokens,
      events,
      redactor,
    });
    fresh.onExit(nodeId, {
      type: 'run.exit',
      run_id: run.id,
      outcome: 'stopped',
      reason: 'interrupted',
      exit_code: 130,
      oom: false,
      killed: false,
      at: '2026-11-25T18:05:00.000Z',
    });
    expect(mdb.repos.runs.get(run.id)).toMatchObject({ status: 'stopped', reason: 'stopped by owner' });
    expect(mdb.repos.runs.stopRequest(run.id)).toBeNull();
    // No request and no reason from the node: never an empty reason.
    const bare = mkRun({ status: 'running', mode: 'chat', reason: 'idle for 30m' } as never);
    exit(bare, '');
    expect(mdb.repos.runs.get(bare.id)).toMatchObject({ status: 'stopped', reason: 'stopped on its node' });
  });
});

describe('work runs kept on a usage limit (VM-1677)', () => {
  const exit = (runId: string, extra: Record<string, unknown> = {}) =>
    dispatcher.onExit(nodeId, {
      type: 'run.exit',
      run_id: runId,
      outcome: 'limited',
      reason: 'usage limit reached (five_hour)',
      exit_code: 1,
      oom: false,
      killed: false,
      at: '2026-12-12T10:00:00.000Z',
      ...extra,
    } as never);

  it('work runs ask the node to keep the session on a limit; controller and chat sessions do not', async () => {
    await dispatcher.start(mkRun());
    expect(sent.at(-1)!.run.limit_keep).toEqual({ after_s: LIMIT_KEEP_AFTER_S });
    await dispatcher.start(mkRun({ mode: 'test' } as never));
    expect(sent.at(-1)!.run.limit_keep).toEqual({ after_s: LIMIT_KEEP_AFTER_S });
    await dispatcher.start(mkRun({ mode: 'chat' } as never), { message: 'hi' });
    expect(sent.at(-1)!.run.limit_keep).toBeUndefined();
  });

  it('a kept limited run goes idle (tasks held, no end, no merge); without session_kept it ends limited', () => {
    const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Long work' } as never);
    const kept = mdb.repos.runs.update(mkRun({ task_ids: [task.id] } as never).id, {
      status: 'running',
      session_ref: 'S9',
    } as never) as Run;
    exit(kept.id, { session_kept: true, branches: { workspace: `vibem/run-${kept.id}` } });
    const now = mdb.repos.runs.get(kept.id)!;
    expect(now).toMatchObject({ status: 'idle', ended_at: null });
    expect(now.reason).toMatch(/^usage limit \(usage limit reached \(five_hour\)\) — the session is kept and resumes/);
    expect(isLimitKept(now as Run)).toBe(true);
    expect(mdb.repos.events.list({ type: 'run.idle' })).toHaveLength(1);
    expect(mdb.repos.events.list({ type: 'run.ended' })).toHaveLength(0);

    const quick = mdb.repos.runs.update(mkRun().id, { status: 'running', session_ref: 'S10' } as never) as Run;
    exit(quick.id);
    expect(mdb.repos.runs.get(quick.id)).toMatchObject({ status: 'limited' });
    // A run without a provider session cannot be resumed: it ends limited even when the node kept it.
    const blind = mdb.repos.runs.update(mkRun().id, { status: 'running' } as never) as Run;
    exit(blind.id, { session_kept: true });
    expect(mdb.repos.runs.get(blind.id)).toMatchObject({ status: 'limited' });
  });

  it('a run resumed after a limit keeps the highest peaks and any OOM of its parts (VM-2436)', async () => {
    runs.setDispatcher(dispatcher);
    const limitedThenResumed = async () => {
      const run = mdb.repos.runs.update(mkRun().id, { status: 'running', session_ref: 'S1' } as never) as Run;
      const first = { peak_memory_mb: 6000, limit_mb: 8192, pids_peak: 900, pids_limit: 4096, pids_refused: 2 };
      exit(run.id, { ...first, oom: true, session_kept: true });
      expect(mdb.repos.runs.get(run.id)).toMatchObject({ status: 'idle', resources_used: { ...first, oom: true } });
      await runs.resumeLimited(mdb.repos.runs.get(run.id)!, 'The usage limit reset; go on.', 'system');
      mdb.repos.runs.update(run.id, { status: 'running' });
      // The last part is short, in a new container measured from zero.
      const last = { peak_memory_mb: 300, limit_mb: 8192, pids_peak: 40, pids_limit: 2048, pids_refused: 0 };
      exit(run.id, { ...last, outcome: 'succeeded', reason: 'done', exit_code: 0 });
      return mdb.repos.runs.get(run.id)!;
    };
    expect(await limitedThenResumed()).toMatchObject({
      status: 'succeeded',
      resources_used: { peak_memory_mb: 6000, oom: true, pids_peak: 900, pids_limit: 2048, pids_refused: 2 },
    });
    // The default limit of the mode covers what such runs needed (VM-974).
    for (let i = 0; i < 4; i++) await limitedThenResumed();
    const measured = measuredMemory(mdb.repos.runs.list({ project_id: project.id }), 'dev');
    expect(measured?.limit_mb).toBeGreaterThanOrEqual(6000);
  });

  it('RunService.resumeLimited: the same session on its account, or moved with the old node login named', async () => {
    runs.setDispatcher(dispatcher);
    const a = mdb.repos.accounts.create({ provider: 'claude', name: 'claude-a', kind: 'subscription' });
    const b = mdb.repos.accounts.create({ provider: 'claude', name: 'claude-b', kind: 'subscription' });
    const run = mdb.repos.runs.update(mkRun({ account_id: a.id } as never).id, {
      status: 'running',
      session_ref: 'S11',
    } as never) as Run;
    exit(run.id, { session_kept: true });
    await runs.resumeLimited(mdb.repos.runs.get(run.id)!, 'The usage limit reset; continue.', 'system');
    expect(sent.at(-1)!.run).toMatchObject({
      id: run.id,
      resume_session: 'S11',
      prompt: 'The usage limit reset; continue.',
      account: { id: a.id },
      limit_keep: { after_s: LIMIT_KEEP_AFTER_S },
    });
    expect(sent.at(-1)!.run.resume_from_account).toBeUndefined();
    expect(sent.at(-1)!.run.context).toBeUndefined();
    expect(mdb.repos.runs.get(run.id)).toMatchObject({ status: 'starting', account_id: a.id });
    // Limited again: kept again, then moved to claude-b — the node copies the session from claude-a's login.
    exit(run.id, { session_kept: true });
    await runs.resumeLimited(mdb.repos.runs.get(run.id)!, 'Moved.', 'system', b);
    expect(sent.at(-1)!.run).toMatchObject({
      resume_session: 'S11',
      account: { id: b.id, name: 'claude-b', node_login: true },
      resume_from_account: { id: a.id, name: 'claude-a' },
    });
    expect(mdb.repos.runs.get(run.id)).toMatchObject({ status: 'starting', account_id: b.id });
    const resumed = mdb.repos.events.list({ type: 'run.limit_resumed', order: 'asc' });
    expect(resumed.map((e) => e.data)).toEqual([
      expect.objectContaining({ moved: false, account_id: a.id }),
      expect.objectContaining({ moved: true, account_id: b.id, from_account_id: a.id }),
    ]);
    // Only kept (idle) sessions resume.
    await expect(runs.resumeLimited(mdb.repos.runs.get(run.id)!, 'x', 'system')).rejects.toThrow(/only kept/);
  });

  it('a kept session on a node that went unreachable ends lost (tasks back to the queue); idle chats stay', () => {
    const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Kept work' } as never);
    mdb.repos.tasks.update(task.id, { status: 'in_progress' } as never);
    const run = mdb.repos.runs.update(mkRun({ task_ids: [task.id] } as never).id, {
      status: 'running',
      session_ref: 'S13',
    } as never) as Run;
    exit(run.id, { session_kept: true });
    const chat = mkRun({ mode: 'chat', status: 'idle', session_ref: 'C1' } as never);
    dispatcher.onNodeUnreachable({ id: nodeId, name: 'pi' }, 10);
    expect(mdb.repos.runs.get(run.id)).toMatchObject({
      status: 'lost',
      reason: 'node pi unreachable for 10 min; the session kept on its usage limit is gone',
    });
    expect(mdb.repos.tasks.get(task.id)?.status).toBe('ready');
    expect(mdb.repos.runs.get(chat.id)?.status).toBe('idle');
  });

  it('a refused resume leaves the run idle on its old account; endLimitKept ends it limited and drops the worktree', async () => {
    const a = mdb.repos.accounts.create({ provider: 'claude', name: 'claude-a', kind: 'subscription' });
    const b = mdb.repos.accounts.create({ provider: 'claude', name: 'claude-b', kind: 'subscription' });
    const failing = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: {
        startRun: () => Promise.reject(new Error('node busy')),
        stopRun: (_node, runId, reason) => {
          stops.push(`${runId}:${reason}`);
          return Promise.resolve(true);
        },
      },
      runs,
      tokens,
      events,
      redactor,
    });
    runs.setDispatcher(failing);
    const run = mdb.repos.runs.update(mkRun({ account_id: a.id } as never).id, {
      status: 'running',
      session_ref: 'S12',
    } as never) as Run;
    exit(run.id, { session_kept: true });
    const reason = mdb.repos.runs.get(run.id)!.reason;
    await expect(runs.resumeLimited(mdb.repos.runs.get(run.id)!, 'x', 'system', b)).rejects.toThrow(/node busy/);
    expect(mdb.repos.runs.get(run.id)).toMatchObject({ status: 'idle', account_id: a.id, reason });
    await runs.endLimitKept(mdb.repos.runs.get(run.id)!, 'usage limit: nobody could resume it', 'system');
    expect(mdb.repos.runs.get(run.id)).toMatchObject({
      status: 'limited',
      reason: 'usage limit: nobody could resume it',
    });
    expect(stops).toContain(`${run.id}:usage limit: nobody could resume it`);
  });
});

describe('NodeRunDispatcher git (task 269)', () => {
  it('recovers provider credentials on re-adoption without rotating a live run token (VM-2013)', async () => {
    const git = new FakeGitProvider();
    await git.createRepo({ name: 'alpha-workspace' } as never);
    const remote = git.repos.get('alpha-workspace')!.cloneUrl;
    mdb.repos.repos.update(mdb.repos.repos.list(project.id)[0]!.id, { remote });
    const key = randomBytes(32);
    const master = () => {
      const redactor = new Redactor();
      const readProxy = new GitReadProxy(Date.now, mdb.repos.gitGrants);
      const vault = new SecretVault({ repos: mdb.repos, key, redactor });
      const dispatch = new NodeRunDispatcher({
        repos: mdb.repos,
        nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
        runs,
        tokens,
        events,
        redactor,
        git,
        readProxy,
        vault,
      });
      return { dispatch, redactor, readProxy, vault };
    };
    const first = master();
    const run = mkRun();
    await first.dispatch.start(run);
    mdb.repos.runs.update(run.id, { status: 'running' });
    const identity = { id: run.id, project_id: project.id, node_id: nodeId };
    const original = first.dispatch.sessionEnv(identity);
    const row = mdb.repos.gitGrants.recover()[0]!;
    expect(row.value_enc).not.toContain(original.VIBEM_GIT_PUSH_TOKEN!);
    expect(first.vault.runGit.open('another-run', row.value_enc)).toBeUndefined();
    const next = master();
    const adopted = next.dispatch.sessionEnv({ ...identity, adopt: true });
    expect(adopted).toMatchObject({
      VIBEM_GIT_USER: expect.any(String),
      VIBEM_GIT_ORIGIN: new URL(remote).origin,
      VIBEM_GIT_PUSH_TOKEN: expect.any(String),
    });
    expect(adopted.VIBEM_GIT_PUSH_TOKEN === original.VIBEM_GIT_PUSH_TOKEN).toBe(true);
    expect(adopted.VIBEM_TOKEN).toBeUndefined();
    expect(next.redactor.redactString(adopted.VIBEM_GIT_PUSH_TOKEN!)).not.toBe(adopted.VIBEM_GIT_PUSH_TOKEN);
    expect(next.readProxy.access(original.VIBEM_GIT_READ_TOKEN!)).toMatchObject({
      runId: run.id,
      push: { branch: `vibem/run-${run.id}` },
    });
    next.dispatch.onExit(nodeId, {
      type: 'run.exit',
      run_id: run.id,
      outcome: 'succeeded',
      reason: 'finished',
      exit_code: 0,
      oom: false,
      killed: false,
      at: new Date().toISOString(),
    });
    expect(next.readProxy.access(original.VIBEM_GIT_READ_TOKEN!)).toBeUndefined();
    expect(mdb.sqlite.prepare('select count(*) as n from run_git_env').get()).toEqual({ n: 0 });
  });

  it('a gitea provider adds VIBEM_GITEA_URL (the gitea MCP host) to the session env (task 292)', async () => {
    const git = new FakeGitProvider();
    (git as { name: string }).name = 'gitea';
    await git.createRepo({ name: 'alpha-workspace' } as never);
    const remote = git.repos.get('alpha-workspace')!.cloneUrl;
    mdb.repos.repos.update(mdb.repos.repos.list(project.id)[0]!.id, { remote });
    seedMcpCatalog(mdb.repos);
    const started: NodeRunStartMessage['run'][] = [];
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: {
        startRun: (_node, r) => {
          started.push(r);
          return Promise.resolve();
        },
        stopRun: () => Promise.resolve(true),
      },
      runs,
      tokens,
      events,
      redactor,
      git,
    });
    const run = mkRun();
    await d.start(run);
    expect(d.sessionEnv({ id: run.id, project_id: project.id, node_id: nodeId }).VIBEM_GITEA_URL).toBe(
      new URL(remote).origin,
    );
    // With a gitea provider the gitea MCP server is part of the run, its references kept.
    expect(started[0]!.mcp_servers?.find((s) => s.name === 'gitea')).toMatchObject({
      transport: 'stdio',
      command: 'gitea-mcp',
      env: { GITEA_HOST: '${VIBEM_GITEA_URL}', GITEA_ACCESS_TOKEN: '${VIBEM_GIT_TOKEN}' },
      tool_allowlist: [],
    });
  });

  it('a provider without run tokens (Gitea regular mode): node-only provider credentials, none for the container (task VM-178)', async () => {
    const git = new FakeGitProvider();
    await git.createRepo({ name: 'alpha-workspace' } as never);
    const remote = git.repos.get('alpha-workspace')!.cloneUrl;
    const ws = mdb.repos.repos.list(project.id)[0]!;
    mdb.repos.repos.update(ws.id, { remote });
    // A repo with its own credential and a remote of another project stay out (tasks 332, 414).
    mdb.repos.repos.create({
      project_id: project.id,
      name: 'ext',
      role: 'code',
      remote: 'http://other/x.git',
      credential: 'X',
    } as never);
    const issue = vi.spyOn(git, 'issueScopedToken');
    const mk = () =>
      new NodeRunDispatcher({
        repos: mdb.repos,
        nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
        runs,
        tokens,
        events,
        redactor,
        git,
      });
    const expectFallback = (env: Record<string, string>) => {
      expect(env.VIBEM_GIT_TOKEN).toBeUndefined();
      expect(env.VIBEM_GIT_PUSH_TOKEN).toBeUndefined();
      expect(JSON.parse(env.VIBEM_GIT_REMOTE_CREDS!)).toEqual([
        { repo: 'workspace', remote, username: 'vibem', password: 'fake-admin-token' },
      ]);
      expect(redactor.redactString('fake-admin-token')).not.toContain('fake-admin-token');
    };
    // Known up front (capabilities.scopedTokens = false).
    git.capabilities.scopedTokens = false;
    const d = mk();
    const run = mkRun();
    await d.start(run);
    expectFallback(d.sessionEnv({ id: run.id, project_id: project.id, node_id: nodeId }));
    expect(issue).not.toHaveBeenCalled();
    // Found out by the first token call (a Gitea token's mode is known after its first request).
    git.capabilities.scopedTokens = true;
    issue.mockImplementationOnce(() => {
      git.capabilities.scopedTokens = false;
      return Promise.reject(new GitProviderError('unauthorized', 'needs a site-admin token', 403));
    });
    const d2 = mk();
    const run2 = mkRun();
    await d2.start(run2);
    expectFallback(d2.sessionEnv({ id: run2.id, project_id: project.id, node_id: nodeId }));
    // Other provider failures stay failures: no credentials, logged.
    git.capabilities.scopedTokens = true;
    issue.mockRejectedValueOnce(new GitProviderError('unavailable', 'down'));
    const d3 = mk();
    const run3 = mkRun();
    await d3.start(run3);
    expect(
      d3.sessionEnv({ id: run3.id, project_id: project.id, node_id: nodeId }).VIBEM_GIT_REMOTE_CREDS,
    ).toBeUndefined();
  });

  it('a repo on another host gets a node-only token of that host, revoked at run end (VM-3117)', async () => {
    const own = new FakeGitProvider();
    await own.createRepo({ name: 'a' });
    const other = new FakeGitProvider();
    await other.createRepo({ name: 'port' });
    const remote = other.repos.get('port')!.cloneUrl;
    mdb.repos.repos.create({ project_id: project.id, name: 'port', remote, host: 'personal', provider_access: true });
    const issue = vi.spyOn(other, 'issueScopedToken');
    const revoke = vi.spyOn(other, 'revokeScopedTokens');
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
      runs,
      tokens,
      events,
      redactor,
      git: own,
      gitFor: {
        forProject: () => own,
        forRepo: (r) => (r.host ? other : own),
      },
    });
    const run = mkRun();
    await d.start(run);
    const env = d.sessionEnv({ id: run.id, project_id: project.id, node_id: nodeId });
    const creds = JSON.parse(env.VIBEM_GIT_REMOTE_CREDS!) as { repo: string; password: string }[];
    expect(creds).toEqual([expect.objectContaining({ repo: 'port', remote })]);
    expect(issue.mock.calls[0]![0]).toMatchObject({ repos: [{ name: 'port', access: 'write' }], scope: 'write' });
    expect(redactor.redactString(creds[0]!.password)).not.toContain(creds[0]!.password);
    (d as unknown as { endGit(id: string): void }).endGit(run.id);
    await vi.waitFor(() => expect(revoke).toHaveBeenCalled());
  });

  it("a failing project provider does not take the other host's credentials (VM-3117)", async () => {
    const own = new FakeGitProvider();
    await own.createRepo({ name: 'alpha-workspace' } as never);
    const ws = mdb.repos.repos.list(project.id)[0]!;
    mdb.repos.repos.update(ws.id, { remote: own.repos.get('alpha-workspace')!.cloneUrl, provider_access: true });
    vi.spyOn(own, 'issueScopedToken').mockRejectedValue(new Error('home is down'));
    const other = new FakeGitProvider();
    await other.createRepo({ name: 'port' });
    const remote = other.repos.get('port')!.cloneUrl;
    mdb.repos.repos.create({ project_id: project.id, name: 'port', remote, host: 'personal', provider_access: true });
    const logged: string[] = [];
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
      runs,
      tokens,
      events,
      redactor,
      git: own,
      gitFor: { forProject: () => own, forRepo: (r) => (r.host ? other : own) },
      log: (msg, data) => logged.push(`${msg} ${JSON.stringify(data)}`),
    });
    const run = mkRun();
    await d.start(run);
    const env = d.sessionEnv({ id: run.id, project_id: project.id, node_id: nodeId });
    expect(JSON.parse(env.VIBEM_GIT_REMOTE_CREDS!)).toEqual([expect.objectContaining({ repo: 'port', remote })]);
    expect(env.VIBEM_GIT_TOKEN).toBeUndefined();
    expect(logged.join()).toContain('home is down');
  });

  it('regular mode with the read proxy: a proxy read token for the provider repos only, revoked at run end (VM-237)', async () => {
    const git = new FakeGitProvider();
    git.capabilities.scopedTokens = false;
    await git.createRepo({ name: 'alpha-workspace' } as never);
    const remote = git.repos.get('alpha-workspace')!.cloneUrl;
    mdb.repos.repos.update(mdb.repos.repos.list(project.id)[0]!.id, { remote });
    // A generic remote with its own credential gets no proxy access (the provider does not host it).
    mdb.repos.repos.create({
      project_id: project.id,
      name: 'ext',
      role: 'code',
      remote: 'http://other/x.git',
      credential: 'X',
    } as never);
    const readProxy = new GitReadProxy();
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
      runs,
      tokens,
      events,
      redactor,
      git,
      readProxy,
    });
    const run = mkRun();
    await d.start(run);
    const env = d.sessionEnv({ id: run.id, project_id: project.id, node_id: nodeId });
    expect(env).toMatchObject({ VIBEM_GIT_USER: READ_PROXY_USER, VIBEM_GIT_PROXY: '/git-proxy' });
    // No origin: the node never uses the proxy token for its own git; it keeps the provider credential.
    expect(env.VIBEM_GIT_ORIGIN).toBeUndefined();
    expect(JSON.parse(env.VIBEM_GIT_REMOTE_CREDS!)).toHaveLength(1);
    const grant = readProxy.access(env.VIBEM_GIT_TOKEN!);
    expect(grant).toMatchObject({ runId: run.id, scope: 'project', push: { branch: expect.stringContaining(run.id) } });
    expect(env.VIBEM_GIT_READ_TOKEN).toBe(env.VIBEM_GIT_TOKEN);
    expect(redactor.redactString(env.VIBEM_GIT_TOKEN!)).not.toContain(env.VIBEM_GIT_TOKEN!);
    // The run ends: the token is dead.
    d.onExit(nodeId, {
      type: 'run.exit',
      run_id: run.id,
      outcome: 'succeeded',
      reason: 'done',
      exit_code: 0,
      oom: false,
      killed: false,
      at: '2026-11-25T18:05:00.000Z',
    });
    expect(readProxy.access(env.VIBEM_GIT_TOKEN!)).toBeUndefined();
    // With per-run provider tokens the container keeps the provider's read token, and gets a proxy token of its own
    // for the rest (VM-804: generic remotes, other repos of the project, vibem repo clone).
    git.capabilities.scopedTokens = true;
    const run2 = mkRun();
    await d.start(run2);
    const env2 = d.sessionEnv({ id: run2.id, project_id: project.id, node_id: nodeId });
    // VIBEM_GIT_PROXY stays with a proxy VIBEM_GIT_TOKEN only (an older node would pair it with the provider token).
    expect(env2.VIBEM_GIT_PROXY).toBeUndefined();
    expect(env2.VIBEM_GIT_READ_PROXY).toBe('/git-proxy');
    expect(readProxy.access(env2.VIBEM_GIT_TOKEN!)).toBeUndefined();
    expect(readProxy.access(env2.VIBEM_GIT_READ_TOKEN!)).toMatchObject({ runId: run2.id, scope: 'project' });
    expect(env2.VIBEM_GIT_ORIGIN).toBeDefined();
  });

  it('every run type gets a proxy read token for its project and writable session repos; the global controller reads every project (VM-804)', async () => {
    const readProxy = new GitReadProxy();
    const started: NodeRunStartMessage['run'][] = [];
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: {
        startRun: (_node, r) => {
          started.push(r);
          return Promise.resolve();
        },
        stopRun: () => Promise.resolve(true),
      },
      runs,
      tokens,
      events,
      redactor,
      readProxy,
    });
    for (const mode of RUN_MODES) {
      const run = mkRun({ mode } as never);
      await d.start(run);
      const env = d.sessionEnv({ id: run.id, project_id: project.id, node_id: nodeId });
      expect(env, mode).toMatchObject({ VIBEM_GIT_READ_PROXY: '/git-proxy', VIBEM_GIT_PROXY: '/git-proxy' });
      // The same token pushes the session branch, and only that one (VM-806).
      expect(readProxy.access(env.VIBEM_GIT_READ_TOKEN!), mode).toEqual({
        runId: run.id,
        scope: 'project',
        push: { branch: started.at(-1)!.branch },
      });
      expect(env.VIBEM_GIT_PUSH_BRANCH, mode).toBe(started.at(-1)!.branch);
      // No provider: the proxy token is also the session's git token (older nodes read it there), without an origin.
      expect(env.VIBEM_GIT_TOKEN, mode).toBe(env.VIBEM_GIT_READ_TOKEN);
      expect(env.VIBEM_GIT_ORIGIN, mode).toBeUndefined();
      expect(redactor.redactString(env.VIBEM_GIT_READ_TOKEN!)).not.toContain(env.VIBEM_GIT_READ_TOKEN!);
      // Commit: every type gets the project's repos writable on its own run branch (the node pushes, the master merges).
      const payload = started.at(-1)!;
      expect(payload.branch, mode).toContain(run.id);
      expect(
        payload.repos.map((r) => r.readonly),
        mode,
      ).toEqual([false]);
      d.onExit(nodeId, {
        type: 'run.exit',
        run_id: run.id,
        outcome: 'succeeded',
        reason: 'done',
        exit_code: 0,
        oom: false,
        killed: false,
        at: '2026-12-06T12:00:00.000Z',
      });
      expect(readProxy.access(env.VIBEM_GIT_READ_TOKEN!), `${mode} revoked at run end`).toBeUndefined();
    }
    // The global controller is the internal project's controller: its token reads every project.
    const internal = mdb.repos.projects.create({ slug: 'vibem-internal', name: 'Internal', internal: true } as never);
    const gc = mdb.repos.runs.create({
      project_id: internal.id,
      mode: 'controller',
      provider: 'claude',
      model: 'claude-opus-5-5',
      effort: 'medium',
      node_id: nodeId,
    } as never) as Run;
    await d.start(gc);
    const genv = d.sessionEnv({ id: gc.id, project_id: internal.id, node_id: nodeId });
    expect(readProxy.access(genv.VIBEM_GIT_READ_TOKEN!)).toMatchObject({ runId: gc.id, scope: 'all' });
    // A project's own controller stays within its project.
    const pc = mkRun({ mode: 'controller' } as never);
    await d.start(pc);
    const penv = d.sessionEnv({ id: pc.id, project_id: project.id, node_id: nodeId });
    expect(readProxy.access(penv.VIBEM_GIT_READ_TOKEN!)).toMatchObject({ runId: pc.id, scope: 'project' });
  });

  it('regular mode: the gitea MCP server is left out (not installed, not configured) and the run log says why (VM-238)', async () => {
    const git = new FakeGitProvider();
    (git as { name: string }).name = 'gitea';
    git.capabilities.scopedTokens = false;
    await git.createRepo({ name: 'alpha-workspace' } as never);
    mdb.repos.repos.update(mdb.repos.repos.list(project.id)[0]!.id, {
      remote: git.repos.get('alpha-workspace')!.cloneUrl,
    });
    seedMcpCatalog(mdb.repos);
    const started: NodeRunStartMessage['run'][] = [];
    const logged: { step: string; state: string; detail?: string }[] = [];
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: {
        startRun: (_node, r) => {
          started.push(r);
          return Promise.resolve();
        },
        stopRun: () => Promise.resolve(true),
      },
      runs,
      tokens,
      events,
      redactor,
      git,
      readProxy: new GitReadProxy(),
      runLog: {
        record: (_id, e) => {
          logged.push(e as never);
          return null;
        },
      },
    });
    const run = mkRun();
    await d.start(run);
    const env = d.sessionEnv({ id: run.id, project_id: project.id, node_id: nodeId });
    // The run fetches through the proxy, but its VIBEM_GIT_TOKEN is no Gitea API token and there is no Gitea URL.
    expect(env.VIBEM_GIT_PROXY).toBe('/git-proxy');
    expect(env.VIBEM_GITEA_URL).toBeUndefined();
    expect(started[0]!.mcp_servers?.map((s) => s.name) ?? []).not.toContain('gitea');
    expect(started[0]!.mcp_installs?.map((i) => i.name) ?? []).not.toContain('gitea');
    // Other servers of the mode stay.
    expect(started[0]!.mcp_servers?.map((s) => s.name)).toContain('context7');
    expect(logged).toContainEqual(
      expect.objectContaining({
        step: 'dispatch',
        state: 'info',
        detail: expect.stringMatching(/gitea left out: .*regular mode/),
      }),
    );
  });

  it("retires an ended run's tokens from the redactor after a grace; a failed start revokes its git tokens (VM-688)", async () => {
    const git = new FakeGitProvider();
    await git.createRepo({ name: 'alpha-workspace' } as never);
    mdb.repos.repos.update(mdb.repos.repos.list(project.id)[0]!.id, {
      remote: git.repos.get('alpha-workspace')!.cloneUrl,
    });
    let t = Date.parse('2026-12-04T10:00:00Z');
    const own = new Redactor();
    let refuse = false;
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: {
        startRun: () => (refuse ? Promise.reject(new Error('node refused')) : Promise.resolve()),
        stopRun: () => Promise.resolve(true),
      },
      runs,
      tokens,
      events,
      redactor: own,
      git,
      now: () => t,
    });
    const exit = (runId: string) =>
      d.onExit(nodeId, {
        type: 'run.exit',
        run_id: runId,
        outcome: 'succeeded',
        reason: 'done',
        exit_code: 0,
        oom: false,
        killed: false,
        at: new Date(t).toISOString(),
      });
    const run = mkRun();
    await d.start(run);
    const env = d.sessionEnv({ id: run.id, project_id: project.id, node_id: nodeId });
    const secrets = [env.VIBEM_TOKEN!, env.VIBEM_GIT_TOKEN!, env.VIBEM_GIT_PUSH_TOKEN!];
    // Registered values (redactValues: exact values only; run tokens also match a pattern in redactString).
    for (const s of secrets) expect(own.redactValues(s)).not.toContain(s);
    expect(d.ownSecretCount).toBe(3);
    exit(run.id);
    // Still redacted right after the end: late log and transcript lines.
    for (const s of secrets) expect(own.redactValues(s)).not.toContain(s);
    // The next run's end after the grace takes them out; the redactor no longer grows per run.
    t += SECRET_RETIRE_MS;
    const run2 = mkRun();
    await d.start(run2);
    d.sessionEnv({ id: run2.id, project_id: project.id, node_id: nodeId });
    exit(run2.id);
    for (const s of secrets) expect(own.redactValues(s)).toBe(s);
    expect(d.ownSecretCount).toBe(3); // run2's, until its own grace is over
    // A start the node refuses: the run's git credentials go and its provider tokens are revoked.
    refuse = true;
    const run3 = mkRun();
    await expect(d.start(run3)).rejects.toThrow('node refused');
    await d.gitSettled();
    const principal = [...git.principals.values()][0]!;
    expect(principal.tokens.has(runGitTokenNames(run3.id).read)).toBe(false);
    expect(principal.tokens.has(runGitTokenNames(run3.id).push)).toBe(false);
    expect(d.sessionEnv({ id: run3.id, project_id: project.id, node_id: nodeId }).VIBEM_GIT_TOKEN).toBeUndefined();
  });

  it('issues a project-scoped git token for the session env, records pushed branches and commits at exit', async () => {
    const git = new FakeGitProvider();
    await git.createRepo({ name: 'alpha-workspace' } as never);
    const remote = git.repos.get('alpha-workspace')!.cloneUrl;
    const ws = mdb.repos.repos.list(project.id)[0]!;
    mdb.repos.repos.update(ws.id, { remote });
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
      runs,
      tokens,
      events,
      redactor,
      git,
    });
    const run = mkRun();
    await d.start(run);
    const env = d.sessionEnv({ id: run.id, project_id: project.id, node_id: nodeId });
    expect(env).toMatchObject({
      VIBEM_GIT_USER: expect.stringContaining('alpha'),
      VIBEM_GIT_ORIGIN: new URL(remote).origin,
    });
    const principal = git.principals.get(env.VIBEM_GIT_USER!)!;
    expect(principal.access.get('alpha-workspace')).toBe('write');
    expect(redactor.redactString(env.VIBEM_GIT_TOKEN!)).not.toContain(env.VIBEM_GIT_TOKEN);
    // Task 238: the container's token is read-only; the push token is a separate one (node-only).
    // Task 505: both are named after the run.
    const names = runGitTokenNames(run.id);
    expect(names.read).toBe(`vibem-run-${run.id.toLowerCase()}`);
    expect(principal.tokens.get(names.read)).toBe(env.VIBEM_GIT_TOKEN);
    expect(principal.scopes?.get(names.read)).toBe('read');
    expect(principal.tokens.get(names.push)).toBe(env.VIBEM_GIT_PUSH_TOKEN);
    expect(env.VIBEM_GITEA_URL).toBeUndefined(); // only a gitea provider names the gitea MCP host (task 292)
    expect(principal.scopes?.get(names.push)).toBe('write');
    expect(env.VIBEM_GIT_PUSH_TOKEN).not.toBe(env.VIBEM_GIT_TOKEN);
    expect(redactor.redactString(env.VIBEM_GIT_PUSH_TOKEN!)).not.toContain(env.VIBEM_GIT_PUSH_TOKEN);

    d.onStatus(nodeId, {
      type: 'run.status',
      run_id: run.id,
      status: 'running',
      at: '2026-11-25T18:00:00.000Z',
      image: null,
    });
    d.onExit(nodeId, {
      type: 'run.exit',
      run_id: run.id,
      outcome: 'succeeded',
      reason: 'agent finished',
      exit_code: 0,
      oom: false,
      killed: false,
      at: '2026-11-25T18:05:00.000Z',
      branches: { workspace: `vibem/run-${run.id}` },
      commits: [{ repo: 'workspace', sha: 'b'.repeat(40), message: 'add README' }],
      git_errors: ['lib: push refused'],
    });
    expect(mdb.repos.runs.get(run.id)).toMatchObject({
      status: 'succeeded',
      reason: 'agent finished; git: lib: push refused',
      branches: { workspace: `vibem/run-${run.id}` },
      commits: [{ repo: 'workspace', sha: 'b'.repeat(40), message: 'add README' }],
    });
    // Credentials are forgotten with the run; an ended run gets no session env at all.
    expect((d as unknown as { gitEnv: Map<string, unknown> }).gitEnv.has(run.id)).toBe(false);
    expect(() => d.sessionEnv({ id: run.id, project_id: project.id, node_id: nodeId })).toThrow(/already ended/);
    // ...and revoked at the provider (task 238).
    await d.gitSettled();
    expect(principal.tokens.size).toBe(0);
    expect(git.calls.at(-1)).toBe(`revokeScopedTokens:alpha:${names.read},${names.push}`);
  });

  it('overlapping runs of one project keep their own git tokens; ending one revokes only its own (task 505)', async () => {
    const git = new FakeGitProvider();
    await git.createRepo({ name: 'alpha-workspace' } as never);
    const ws = mdb.repos.repos.list(project.id)[0]!;
    mdb.repos.repos.update(ws.id, { remote: git.repos.get('alpha-workspace')!.cloneUrl });
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
      runs,
      tokens,
      events,
      redactor,
      git,
    });
    const a = mkRun({ mode: 'chat' } as never);
    const b = mkRun({ mode: 'chat' } as never);
    await d.start(a);
    const envA = d.sessionEnv({ id: a.id, project_id: project.id, node_id: nodeId });
    await d.start(b);
    const envB = d.sessionEnv({ id: b.id, project_id: project.id, node_id: nodeId });
    const account = git.principals.get(envA.VIBEM_GIT_USER!)!;
    // B's dispatch did not replace A's tokens (the provider replaces by principal + name).
    expect(account.tokens.get(runGitTokenNames(a.id).push)).toBe(envA.VIBEM_GIT_PUSH_TOKEN);
    expect(account.tokens.get(runGitTokenNames(b.id).push)).toBe(envB.VIBEM_GIT_PUSH_TOKEN);
    d.onExit(nodeId, {
      type: 'run.exit',
      run_id: a.id,
      outcome: 'stopped',
      reason: 'stopped',
      at: '2026-11-28T15:00:00.000Z',
    } as never);
    await d.gitSettled();
    expect(account.tokens.has(runGitTokenNames(a.id).read)).toBe(false);
    expect(account.tokens.has(runGitTokenNames(a.id).push)).toBe(false);
    expect(account.tokens.get(runGitTokenNames(b.id).read)).toBe(envB.VIBEM_GIT_TOKEN);
    expect(account.tokens.get(runGitTokenNames(b.id).push)).toBe(envB.VIBEM_GIT_PUSH_TOKEN);
  });

  it("revokes a run's own tokens also after a master restart (no in-memory principal, task 505)", async () => {
    const git = new FakeGitProvider();
    await git.createRepo({ name: 'alpha-workspace' } as never);
    const ws = mdb.repos.repos.list(project.id)[0]!;
    mdb.repos.repos.update(ws.id, { remote: git.repos.get('alpha-workspace')!.cloneUrl });
    const opts = {
      repos: mdb.repos,
      nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
      runs,
      tokens,
      events,
      redactor,
      git,
    };
    const run = mkRun();
    await new NodeRunDispatcher(opts).start(run);
    const other = mkRun();
    await new NodeRunDispatcher(opts).start(other);
    const restarted = new NodeRunDispatcher(opts);
    restarted.onExit(nodeId, {
      type: 'run.exit',
      run_id: run.id,
      outcome: 'failed',
      reason: 'x',
      at: '2026-11-28T15:00:00.000Z',
    } as never);
    await restarted.gitSettled();
    const account = [...git.principals.values()][0]!;
    expect(account.tokens.has(runGitTokenNames(run.id).push)).toBe(false);
    expect(account.tokens.has(runGitTokenNames(other.id).push)).toBe(true);
  });

  it('repos with their own credential get no provider token (generic remotes, task 332)', async () => {
    const git = new FakeGitProvider();
    await git.createRepo({ name: 'alpha-workspace' } as never);
    const ws = mdb.repos.repos.list(project.id)[0]!;
    mdb.repos.repos.update(ws.id, { remote: git.repos.get('alpha-workspace')!.cloneUrl });
    // A generic remote listed first would otherwise decide the provider origin.
    mdb.repos.repos.create({
      provider_access: true,
      project_id: project.id,
      name: 'aaa',
      remote: 'https://github.com/o/aaa.git',
      credential: 'GH',
    });
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
      runs,
      tokens,
      events,
      redactor,
      git,
    });
    const run = mkRun();
    await d.start(run);
    const env = d.sessionEnv({ id: run.id, project_id: project.id, node_id: nodeId });
    expect(env.VIBEM_GIT_ORIGIN).toBe(new URL(git.repos.get('alpha-workspace')!.cloneUrl).origin);
    const principal = git.principals.get(env.VIBEM_GIT_USER!)!;
    expect([...principal.access.keys()]).toEqual(['alpha-workspace']);
  });

  it("a repo a controller added (no provider_access) gets no grant, even when it is another project's repo (task 414)", async () => {
    const git = new FakeGitProvider();
    await git.createRepo({ name: 'alpha-workspace' } as never);
    await git.createRepo({ name: 'beta-workspace' } as never);
    const ws = mdb.repos.repos.list(project.id)[0]!;
    mdb.repos.repos.update(ws.id, { remote: git.repos.get('alpha-workspace')!.cloneUrl });
    mdb.repos.repos.create({
      project_id: project.id,
      name: 'loot',
      remote: git.repos.get('beta-workspace')!.cloneUrl,
    });
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
      runs,
      tokens,
      events,
      redactor,
      git,
    });
    const run = mkRun();
    await d.start(run);
    const env = d.sessionEnv({ id: run.id, project_id: project.id, node_id: nodeId });
    const principal = git.principals.get(env.VIBEM_GIT_USER!)!;
    expect([...principal.access.keys()]).toEqual(['alpha-workspace']);
  });

  it('read-only repos only: no push token at all (task 238)', async () => {
    const git = new FakeGitProvider();
    await git.createRepo({ name: 'alpha-workspace' } as never);
    const ws = mdb.repos.repos.list(project.id)[0]!;
    mdb.repos.repos.update(ws.id, { remote: git.repos.get('alpha-workspace')!.cloneUrl, readonly: true });
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
      runs,
      tokens,
      events,
      redactor,
      git,
    });
    const run = mkRun();
    await d.start(run);
    const env = d.sessionEnv({ id: run.id, project_id: project.id, node_id: nodeId });
    expect(env.VIBEM_GIT_TOKEN).toEqual(expect.any(String));
    expect(env.VIBEM_GIT_PUSH_TOKEN).toBeUndefined();
  });

  it('automation scripts get a read-scoped token of the same account without changing a run’s access (task 356)', async () => {
    const git = new FakeGitProvider();
    await git.createRepo({ name: 'alpha-workspace' } as never);
    const ws = mdb.repos.repos.list(project.id)[0]!;
    mdb.repos.repos.update(ws.id, { remote: git.repos.get('alpha-workspace')!.cloneUrl });
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
      runs,
      tokens,
      events,
      redactor,
      git,
    });
    const run = mkRun();
    await d.start(run);
    const repos = mdb.repos.repos.list(project.id).map((r) => ({ ...r }) as never);
    const env = (await d.scriptGitEnv(project.id, project.slug, repos, 'vibem-script-x'))!;
    expect(env).toMatchObject({ VIBEM_GIT_TOKEN: expect.any(String), VIBEM_GIT_ORIGIN: expect.any(String) });
    expect(env.VIBEM_GIT_PUSH_TOKEN).toBeUndefined();
    const account = [...git.principals.values()][0]!;
    // Same account as the run: its write access stays, the script's token is read-scoped and has its own label.
    expect(git.principals.size).toBe(1);
    expect(account.access.get('alpha-workspace')).toBe('write');
    expect(account.scopes?.get('vibem-script-x')).toBe('read');
    expect(account.tokens.has(runGitTokenNames(run.id).push)).toBe(true);
    await d.revokeScriptGit(project.slug, 'vibem-script-x');
    expect(account.tokens.has('vibem-script-x')).toBe(false);
    expect(account.tokens.has(runGitTokenNames(run.id).push)).toBe(true);
    // A workspace terminal (task 481) gets a read and a push token named after it; both go when it ends.
    const term = (await d.terminalGitEnv(project.id, project.slug, repos, 'vibem-term-x'))!;
    expect(term).toMatchObject({ VIBEM_GIT_TOKEN: expect.any(String), VIBEM_GIT_PUSH_TOKEN: expect.any(String) });
    expect(account.scopes?.get('vibem-term-x')).toBe('read');
    expect(account.scopes?.get('vibem-term-x-push')).toBe('write');
    await d.revokeTerminalGit(project.slug, 'vibem-term-x');
    expect(account.tokens.has('vibem-term-x')).toBe(false);
    expect(account.tokens.has('vibem-term-x-push')).toBe(false);
    expect(account.tokens.has(runGitTokenNames(run.id).push)).toBe(true);
  });
});

describe('work the node keeps after a failed push (VM-2283)', () => {
  const exit = (run: Run, extra: object = {}) =>
    dispatcher.onExit(nodeId, {
      type: 'run.exit',
      run_id: run.id,
      outcome: 'succeeded',
      reason: 'agent finished',
      exit_code: 0,
      oom: false,
      killed: false,
      at: new Date().toISOString(),
      git_errors: ['workspace: connection refused'],
      work_kept: true,
      ...extra,
    });
  const at = (run: Run) => (mdb.repos.runs.get(run.id) as Run).stamps?.work_kept;

  it('marks the run, so its node may fetch credentials, and says so in the end reason', () => {
    const run = mkRun({ status: 'running' });
    exit(run);
    expect(at(run)).toBeDefined();
    expect(mdb.repos.runs.get(run.id)).toMatchObject({
      status: 'succeeded',
      reason: expect.stringMatching(/connection refused; the node keeps the work/) as string,
    });
    const clean = mkRun({ status: 'running' });
    exit(clean, { git_errors: undefined, work_kept: undefined });
    expect(at(clean)).toBeUndefined();
  });

  it('for a run ended while its node was away only until an exit of it was handled', () => {
    const away = mkRun({ status: 'stopped' });
    exit(away);
    expect(at(away)).toBeDefined();
    const handled = mkRun({ status: 'running' });
    exit(handled, { work_kept: undefined, limit_mb: 1024 });
    exit(handled);
    expect(at(handled)).toBeUndefined();
  });

  it('for a sleeping session until a later turn pushed it; a failed wake-up changes nothing (VM-2869)', () => {
    const chat = mkRun({ status: 'running', mode: 'chat', session_ref: 'S1' } as never);
    exit(chat, { outcome: 'idle' });
    expect(at(chat)).toBeDefined();
    expect(mdb.repos.runs.get(chat.id)?.reason).toContain('pushes it after the next turn or when the session ends');
    const wake = () => mdb.repos.runs.update(chat.id, { status: 'starting' });
    wake();
    exit(chat, { outcome: 'idle', resume_failed: true, git_errors: undefined, work_kept: undefined });
    expect(at(chat)).toBeDefined();
    wake();
    exit(chat, { outcome: 'idle', git_errors: undefined, work_kept: undefined });
    expect(at(chat)).toBeUndefined();
  });

  it('for a session its node restart cut off mid-turn, not for one that was only waking up (VM-2961)', () => {
    const [chat, waking] = (['running', 'starting'] as const).map(
      (status) => mdb.repos.runs.update(mkRun({ mode: 'chat' }).id, { status, session_ref: 'S1' } as never) as Run,
    ) as [Run, Run];
    dispatcher.onNodeSessions(nodeId, []);
    expect([chat, waking].map((r) => mdb.repos.runs.get(r.id)?.status)).toEqual(['idle', 'idle']);
    expect(at(chat)).toBeDefined();
    expect(at(waking)).toBeUndefined();
    // Its next turn pushes the work.
    mdb.repos.runs.update(chat.id, { status: 'running' });
    exit(chat, { outcome: 'idle', git_errors: undefined, work_kept: undefined });
    expect(at(chat)).toBeUndefined();
  });

  it('a node that comes back hears that such a session ended meanwhile (VM-2869)', () => {
    const ended = (daysAgo: number, stamps: Partial<NonNullable<Run['stamps']>>) => {
      const { id } = mkRun({ status: 'stopped', mode: 'chat' } as never);
      const ended_at = new Date(Date.now() - daysAgo * 86_400_000).toISOString();
      return mdb.repos.runs.update(id, { reason: 'stopped by owner', ended_at, stamps } as never) as Run;
    };
    const kept = { work_kept: { at: new Date().toISOString() } };
    const away = ended(1, kept);
    ended(1, {}); // everything is pushed
    ended(8, kept); // its node gets no credentials any more
    const stop = vi.spyOn(dispatcher, 'stop').mockResolvedValue(true);
    dispatcher.onNodeSessions(nodeId, []);
    expect(stop.mock.calls.map(([r, why]) => [r.id, why])).toEqual([[away.id, 'stopped by owner']]);
    stop.mockRestore();
  });
});

describe('NodeRunDispatcher.onNodeSessions (task 269)', () => {
  it('ends the active runs a (re)connected node no longer has as lost; live and other nodes untouched', () => {
    const otherNode = mdb.repos.nodes.create({ name: 'x86', url: 'http://x86', arch: 'amd64' } as never).id;
    const live = mkRun({ status: 'running' } as never);
    const gone = mkRun({ status: 'running' } as never);
    const starting = mkRun({ status: 'starting' } as never);
    const queued = mkRun({ status: 'queued' } as never);
    const elsewhere = mkRun({ status: 'running', node_id: otherNode } as never);
    tokens.create({ scope: `run:${gone.id}` });
    dispatcher.onNodeSessions(nodeId, [live.id]);
    const status = (r: Run) => mdb.repos.runs.get(r.id)?.status;
    expect([live, gone, starting, queued, elsewhere].map(status)).toEqual([
      'running',
      'lost',
      'lost',
      'queued',
      'running',
    ]);
    expect(mdb.repos.runs.get(gone.id)?.reason).toMatch(/node restarted/);
    expect(mdb.repos.apiTokens.list({ scope: `run:${gone.id}` })).toHaveLength(0);
  });

  it('a reconnect without a restart keeps every running session; a restart says why the node restarted (VM-528)', () => {
    const a = mkRun({ status: 'running' } as never);
    const b = mkRun({ status: 'running' } as never);
    tokens.create({ scope: `run:${a.id}` });
    // The channel dropped and came back: the same process lists both sessions — nothing ends, tokens stay.
    dispatcher.onNodeSessions(nodeId, [a.id, b.id]);
    dispatcher.onNodeSessions(nodeId, [b.id, a.id]);
    expect([a, b].map((r) => mdb.repos.runs.get(r.id)?.status)).toEqual(['running', 'running']);
    expect(mdb.repos.apiTokens.list({ scope: `run:${a.id}` })).toHaveLength(1);
    // A real restart: the new process has no sessions and tells why the old one ended.
    dispatcher.onNodeSessions(nodeId, [], {
      cause: 'killed',
      at: null,
      detail:
        'the previous node process (started 2026-12-02T20:00:00.000Z) was killed without a clean stop: an OOM kill',
    });
    expect(mdb.repos.runs.get(a.id)).toMatchObject({ status: 'lost' });
    expect(mdb.repos.runs.get(a.id)?.reason).toBe(
      'the node restarted (the previous node process (started 2026-12-02T20:00:00.000Z) was killed without a clean stop: an OOM kill); the session is gone',
    );
  });
});

describe('a lost run’s review tasks (VM-632)', () => {
  it('a node restart ends the run lost: its task in review whose branch never merged goes back to ready', () => {
    const reviewed = mdb.repos.tasks.create({ project_id: project.id, title: 'Done before the restart' } as never);
    mdb.repos.tasks.update(reviewed.id, { status: 'review', handoff: 'feature and tests done' } as never);
    const working = mdb.repos.tasks.create({ project_id: project.id, title: 'Half done' } as never);
    mdb.repos.tasks.update(working.id, { status: 'in_progress' } as never);
    const run = mkRun({ status: 'running', task_ids: [reviewed.id, working.id] } as never);
    dispatcher.onNodeSessions(nodeId, []);
    expect(mdb.repos.runs.get(run.id)?.status).toBe('lost');
    expect(mdb.repos.tasks.get(working.id)?.status).toBe('ready');
    const back = mdb.repos.tasks.get(reviewed.id)!;
    expect(back.status).toBe('ready');
    expect(back.handoff).toMatch(new RegExp(`^Back from review: run ${run.id} ended lost \\(the node restarted`));
    // The unreachable-node sweep does the same.
    const t2 = mdb.repos.tasks.create({ project_id: project.id, title: 'Reviewed elsewhere' } as never);
    mdb.repos.tasks.update(t2.id, { status: 'review' } as never);
    const r2 = mkRun({ status: 'running', task_ids: [t2.id] } as never);
    dispatcher.onNodeUnreachable({ id: nodeId, name: 'pi' }, 10);
    expect(mdb.repos.runs.get(r2.id)?.status).toBe('lost');
    expect(mdb.repos.tasks.get(t2.id)?.status).toBe('ready');
  });
});

describe('permissions snapshot (task VM-900)', () => {
  it('a run’s permissions are fixed at dispatch; a later change does not alter them; controllers get none', async () => {
    mdb.repos.config.put({ permissions: { dev: { memory: { read: 'deny' } } } } as never);
    const dev = mkRun();
    await dispatcher.start(dev);
    const stamp = mdb.repos.runs.get(dev.id)!.stamps.permissions!;
    expect(stamp).toMatchObject({ role: 'dev', global: { memory: { read: 'deny' } }, project: null });
    expect(stamp.at).toMatch(/^\d{4}-/);
    mdb.repos.config.put({ permissions: { dev: { '*': 'allow' } } } as never);
    // A re-dispatch keeps the first snapshot.
    await dispatcher.start(mdb.repos.runs.get(dev.id)!);
    expect(mdb.repos.runs.get(dev.id)!.stamps.permissions).toEqual(stamp);
    const ctl = mkRun({ mode: 'controller' } as never);
    await dispatcher.start(ctl, { message: 'Status?' });
    expect(mdb.repos.runs.get(ctl.id)!.stamps.permissions).toBeUndefined();
  });
});

describe('global controller chats share one container (VM-2121)', () => {
  it('the internal project controller gets share_key; host runs, project controllers and work runs do not', async () => {
    const internal = mdb.repos.projects.create({ slug: 'vibem-internal', name: 'Internal', internal: true } as never);
    const inInternal = (extra: Partial<Run> = {}) =>
      mkRun({ project_id: internal.id, mode: 'controller', ...extra } as never);
    await dispatcher.start(inInternal(), { message: 'Status?' });
    expect(sent.at(-1)!.run.share_key).toBe(controllerShareKey(internal.id));
    await dispatcher.start(inInternal({ chat_id: 'C1' } as never), { message: 'Side chat' });
    expect(sent.at(-1)!.run.share_key).toBe(controllerShareKey(internal.id));
    await dispatcher.start(inInternal({ runtime: 'host' } as never), { message: 'On the host' });
    expect(sent.at(-1)!.run.share_key).toBeUndefined();
    await dispatcher.start(mkRun({ mode: 'controller' } as never), { message: 'Project controller' });
    expect(sent.at(-1)!.run.share_key).toBeUndefined();
    await dispatcher.start(mkRun());
    expect(sent.at(-1)!.run.share_key).toBeUndefined();
    expect(controllerShareKey('01ABC')).toBe('controller-01abc');
  });
});

describe('interactive sessions (task 360)', () => {
  const withRef = (extra: Partial<Run>, ref: string) => {
    const r = mkRun(extra);
    return mdb.repos.runs.update(r.id, { session_ref: ref } as never) as Run;
  };
  it('controller/chat runs start interactive; an idle exit keeps the run resumable; resume sends the session', async () => {
    const chat = mkRun({ mode: 'chat' } as never);
    await dispatcher.start(chat, { message: 'Hello agent' });
    const payload = sent.at(-1)!.run;
    expect(payload.interactive).toEqual({ idle_minutes: 30 });
    expect(payload.prompt.trimEnd().endsWith('Hello agent')).toBe(true);
    // No stored chat prompt here: the built-in chat harness, never the task loop's fallback (VM-813).
    expect(payload.prompt).toContain('# Chat with the owner');
    expect(payload.prompt).not.toContain('Pick the next task with');
    expect(payload.autocommit).toBeUndefined();
    // Controller and chat sessions never time out (task VM-87); work runs keep the mode's limit.
    expect(payload.max_run_minutes).toBeNull();
    expect(payload.warn_before_minutes).toBeUndefined();
    expect(payload.background_hold_minutes).toBeUndefined();
    expect(payload.leftover_grace_minutes).toBeUndefined();
    await dispatcher.start(mkRun({ mode: 'controller' } as never), { message: 'Status?' });
    expect(sent.at(-1)!.run.max_run_minutes).toBeNull();
    const dev = mkRun();
    await dispatcher.start(dev);
    expect(sent.at(-1)!.run.interactive).toBeUndefined();
    expect(sent.at(-1)!.run.max_run_minutes).toBe(120);
    // The time-left warning (task VM-169): work runs only.
    expect(sent.at(-1)!.run.warn_before_minutes).toBe(15);
    // The background-job hold cap (task VM-338): work runs only.
    expect(sent.at(-1)!.run.background_hold_minutes).toBe(10);
    expect(sent.at(-1)!.run.leftover_grace_minutes).toBe(5);
    // Workshop chats auto-commit after every turn (task 439); its other runs do not.
    mdb.repos.projects.update(project.id, { kind: 'workshop' });
    // …and start with the earlier chats' summaries (task 440).
    mdb.repos.memory.create({
      project_id: project.id,
      kind: 'run_summary',
      title: 'chat X1Y2Z3: Root the tablet',
      body: 'Bootloader stays locked.',
      tags: ['run:01m8old', 'chat', 'workshop', 'generated'],
      source: 'system',
    } as never);
    await dispatcher.start(mkRun({ mode: 'chat' } as never), { message: 'Clean up the TV' });
    expect(sent.at(-1)!.run.autocommit).toBe(true);
    expect(sent.at(-1)!.run.prompt).toContain('## Earlier chats in this workshop');
    expect(sent.at(-1)!.run.prompt).toContain('Bootloader stays locked.');
    await dispatcher.start(mkRun());
    expect(sent.at(-1)!.run.autocommit).toBeUndefined();
    mdb.repos.projects.update(project.id, { kind: 'product' });
    // A work run the owner took over resumes interactively (task 81).
    const taken = mdb.repos.runs.update(mkRun().id, {
      takeover: true,
      session_ref: 'S7',
      status: 'idle',
    } as never) as Run;
    await dispatcher.resume(taken, 'Try the other approach');
    expect(sent.at(-1)!.run).toMatchObject({ interactive: { idle_minutes: 30 }, resume_session: 'S7' });

    mdb.repos.runs.update(chat.id, { status: 'running', session_ref: 'S1' } as never);
    tokens.create({ scope: `run:${chat.id}` });
    const at = '2026-11-27T10:00:00.000Z';
    dispatcher.onExit(nodeId, {
      type: 'run.exit',
      run_id: chat.id,
      outcome: 'idle',
      reason: 'idle for 30 min',
      exit_code: 0,
      oom: false,
      killed: false,
      at,
    });
    expect(mdb.repos.runs.get(chat.id)).toMatchObject({ status: 'idle', reason: 'idle for 30 min', ended_at: null });
    expect(mdb.repos.apiTokens.list({ scope: `run:${chat.id}` })).toHaveLength(0);
    expect(mdb.repos.events.list({ order: 'asc' }).map((e) => e.type)).toContain('run.idle');

    await dispatcher.resume(mdb.repos.runs.get(chat.id)!, 'And now?');
    const again = sent.at(-1)!.run;
    expect(again).toMatchObject({ id: chat.id, prompt: 'And now?', resume_session: 'S1', max_run_minutes: null });
    expect(again.context).toBeUndefined();
    // Many idle/resume cycles keep the same provider session and never add a time limit (task VM-87).
    for (let i = 0; i < 5; i++) {
      mdb.repos.runs.update(chat.id, { status: 'running' } as never);
      dispatcher.onExit(nodeId, {
        type: 'run.exit',
        run_id: chat.id,
        outcome: 'idle',
        reason: 'idle for 30 min',
        exit_code: 0,
        oom: false,
        killed: false,
        at,
      });
      expect(mdb.repos.runs.get(chat.id)).toMatchObject({ status: 'idle', session_ref: 'S1', ended_at: null });
      await dispatcher.resume(mdb.repos.runs.get(chat.id)!, `turn ${i}`);
      expect(sent.at(-1)!.run).toMatchObject({ resume_session: 'S1', max_run_minutes: null, prompt: `turn ${i}` });
    }
  });

  it('a chat works on its own vibem/chat-<id> branch; what it pushed is merged once it ends, not while idle (task 80)', async () => {
    const merged: string[] = [];
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: {
        startRun: (_n, r) => {
          sent.push({ run: r } as never);
          return Promise.resolve();
        },
        stopRun: () => Promise.resolve(true),
      },
      runs,
      tokens,
      events,
      merges: {
        afterRun: (run) => {
          merged.push(`${run.id}:${run.status}`);
          return Promise.resolve([]);
        },
      },
    });
    const chat = mkRun({ mode: 'chat' } as never);
    await d.start(chat, { message: 'Rename the CLI flag' });
    expect(sent.at(-1)!.run.branch).toBe(`vibem/chat-${chat.id}`);
    const dev = mkRun();
    await d.start(dev);
    expect(sent.at(-1)!.run.branch).toBe(`vibem/run-${dev.id}`);
    mdb.repos.runs.update(chat.id, { status: 'running', session_ref: 'S9' } as never);
    const exit = { type: 'run.exit' as const, exit_code: 0, oom: false, killed: false, at: '2026-11-27T10:00:00.000Z' };
    const pushed = {
      branches: { workspace: `vibem/chat-${chat.id}` },
      commits: [{ repo: 'workspace', sha: 'abc', message: 'rename flag' }],
    };
    d.onExit(nodeId, { ...exit, run_id: chat.id, outcome: 'idle', reason: 'idle', ...pushed });
    expect(mdb.repos.runs.get(chat.id)).toMatchObject({ status: 'idle', branches: pushed.branches });
    expect(merged).toEqual([]);
    // Stopped while idle (RunService.stop → mergeEnded): the branch recorded at the idle exit is merged.
    d.mergeEnded(runs.end(mdb.repos.runs.get(chat.id)!, 'stopped', 'stopped by owner', 'owner'));
    expect(merged).toEqual([`${chat.id}:stopped`]);
    // Nothing pushed: nothing to merge.
    d.mergeEnded(runs.end(dev, 'stopped', 'x', 'owner'));
    expect(merged).toHaveLength(1);
  });

  it('a node restart leaves interactive sessions with a provider session idle, others lost', () => {
    const withSession = withRef({ mode: 'controller', status: 'running' } as never, 'S2');
    const noSession = mkRun({ mode: 'chat', status: 'running' } as never);
    const work = mkRun({ status: 'running' } as never);
    dispatcher.onNodeSessions(nodeId, []);
    const status = (r: Run) => mdb.repos.runs.get(r.id)?.status;
    expect([withSession, noSession, work].map(status)).toEqual(['idle', 'lost', 'lost']);
  });

  it('RunService.input: running → delivered, idle → resumed (starting), other modes/states 409', async () => {
    const inputs: string[] = [];
    const d = dispatcher as unknown as { input: (r: Run, t: string) => Promise<void> };
    const real = d.input.bind(dispatcher);
    d.input = (r, t) => {
      inputs.push(`${r.id}:${t}`);
      return Promise.resolve();
    };
    try {
      runs.setDispatcher(dispatcher);
      const chat = withRef({ mode: 'chat', status: 'running' } as never, 'S3');
      await runs.input(chat, 'hi', 'owner');
      expect(inputs).toEqual([`${chat.id}:hi`]);
      mdb.repos.runs.update(chat.id, { status: 'idle' } as never);
      const resumed = await runs.input(mdb.repos.runs.get(chat.id)!, 'back', 'owner');
      expect(resumed.status).toBe('starting');
      expect(sent.at(-1)!.run).toMatchObject({ prompt: 'back', resume_session: 'S3' });
      const dev = mkRun({ status: 'running' } as never);
      await expect(runs.input(dev, 'x', 'owner')).rejects.toMatchObject({ details: { reason: 'not_interactive' } });
      const noSession = mkRun({ mode: 'chat', status: 'idle' } as never);
      await expect(runs.input(noSession, 'x', 'owner')).rejects.toMatchObject({ details: { reason: 'no_session' } });
      const ended = mkRun({ mode: 'chat', status: 'stopped' } as never);
      await expect(runs.input(ended, 'x', 'owner')).rejects.toMatchObject({ details: { reason: 'not_running' } });
      // Stopping an idle session ends it without the node.
      const idle = withRef({ mode: 'chat', status: 'idle' } as never, 'S4');
      expect((await runs.stop(idle, 'owner')).status).toBe('stopped');
    } finally {
      d.input = real;
    }
  });

  it('task 450: messages for a running session without live input are queued and resume it once it is idle', async () => {
    const inputs: string[] = [];
    const d = dispatcher as unknown as { input: (r: Run, t: string) => Promise<void> };
    const real = d.input.bind(dispatcher);
    d.input = (r, t) => {
      inputs.push(`${r.id}:${t}`);
      // A Claude session letting go right now refuses the message like the node does.
      return r.session_ref === 'S6'
        ? Promise.reject(HttpError.conflict('the session went idle; resume it'))
        : Promise.resolve();
    };
    const exit = {
      type: 'run.exit' as const,
      outcome: 'idle' as const,
      reason: 'answered; the next message resumes the session',
      exit_code: 0,
      oom: false,
      killed: false,
      at: '2026-11-28T10:00:00.000Z',
    };
    try {
      runs.setDispatcher(dispatcher);
      const codex = withRef(
        { mode: 'controller', status: 'running', provider: 'codex', model: 'gpt-6-luna' } as never,
        'T1',
      );
      expect((await runs.input(codex, 'OK, go ahead', 'owner')).status).toBe('running');
      await runs.input(codex, 'and add a README task', 'owner');
      expect(inputs).toEqual([]);
      const before = sent.length;
      dispatcher.onExit(nodeId, { ...exit, run_id: codex.id });
      await vi.waitFor(() => expect(sent.length).toBe(before + 1));
      expect(sent.at(-1)!.run).toMatchObject({
        id: codex.id,
        prompt: 'OK, go ahead\n\n---\n\nand add a README task',
        resume_session: 'T1',
      });
      expect(mdb.repos.runs.get(codex.id)!.status).toBe('starting');
      expect(mdb.repos.events.list({ type: 'run.input' }).map((e) => e.summary)).toEqual(
        expect.arrayContaining([expect.stringContaining('message queued from owner: OK, go ahead')]),
      );

      const claude = withRef({ mode: 'chat', status: 'running' } as never, 'S6');
      await runs.input(claude, 'one more thing', 'owner');
      expect(inputs).toEqual([`${claude.id}:one more thing`]);
      dispatcher.onExit(nodeId, { ...exit, run_id: claude.id, reason: 'idle for 30 min' });
      await vi.waitFor(() => expect(sent.at(-1)!.run).toMatchObject({ id: claude.id, prompt: 'one more thing' }));

      // A queued message dies with its session.
      const ended = withRef({ mode: 'chat', status: 'running', provider: 'codex' } as never, 'T2');
      await runs.input(ended, 'never delivered', 'owner');
      runs.end(ended, 'stopped', 'stopped by owner', 'owner');
      const count = sent.length;
      runs.idle(mdb.repos.runs.get(ended.id)!, 'x', 'system');
      await new Promise((r) => setTimeout(r, 20));
      expect(sent.length).toBe(count);
    } finally {
      d.input = real;
    }
  });
});

describe('NodeRunDispatcher task files (task VM-150)', () => {
  const file = (name: string, kind: 'image' | 'file', mime: string) => ({
    name,
    mime,
    kind,
    size: 2048,
    data: Buffer.from(name).toString('base64'),
    artifact_id: '01M8A00000000000000000ART1',
  });

  it('a run on a task gets its files under attachments/task-<KEY>/ and the prompt names them; images as images', async () => {
    const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Fix the cart badge' } as never);
    const asked: string[] = [];
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: {
        startRun: (node, run) => {
          sent.push({ node, run });
          return Promise.resolve();
        },
        stopRun: () => Promise.resolve(true),
      },
      runs,
      tokens,
      events,
      redactor,
      taskFiles: (t) => {
        asked.push(t.key);
        return Promise.resolve({
          files: [
            file('101500-badge.png', 'image', 'image/png'),
            file('101501-cart.log', 'file', 'text/plain'),
            file('101502-Договор.pdf', 'file', 'application/pdf'),
          ],
          skipped: 1,
        });
      },
    });
    await d.start(mkRun({ task_ids: [task.id] } as never));
    expect(asked).toEqual([task.key]);
    const msg = sent.at(-1)!.run;
    expect(msg.attachments!.map((a) => [a.path, a.kind])).toEqual([
      [`attachments/task-${task.key}/101500-badge.png`, 'image'],
      [`attachments/task-${task.key}/101501-cart.log`, 'file'],
      [expect.stringMatching(/\/101502-[0-9a-f]{8}\.pdf$/), 'file'],
    ]);
    expect(msg.prompt).toContain(`## Files attached to ${task.key}`);
    expect(msg.prompt).toContain(
      `- attachments/task-${task.key}/101500-badge.png (image/png, 2 KB) — also sent to you as an image`,
    );
    expect(msg.prompt).toContain(`- attachments/task-${task.key}/101501-cart.log (text/plain, 2 KB)`);
    // A name the path cannot carry is told beside it (VM-2648).
    expect(msg.prompt).toMatch(/101502-[0-9a-f]{8}\.pdf \(application\/pdf, 2 KB\) — named "101502-Договор\.pdf"/);
    expect(msg.prompt).toContain('One more file is attached but over the attachment limits');
    expect(msg.prompt).toContain(`\`vibem task files ${task.key}\``);
    // The files follow the task block in the prompt.
    expect(msg.prompt.indexOf('## Files attached')).toBeGreaterThan(msg.prompt.indexOf('## Your task'));
  });

  it('no files: nothing added; a failing loader is logged and the run still starts', async () => {
    const task = mdb.repos.tasks.create({ project_id: project.id, title: 'No files' } as never);
    const logs: string[] = [];
    const mk = (taskFiles: () => Promise<{ files: never[]; skipped: number }>) =>
      new NodeRunDispatcher({
        repos: mdb.repos,
        nodes: {
          startRun: (node, run) => {
            sent.push({ node, run });
            return Promise.resolve();
          },
          stopRun: () => Promise.resolve(true),
        },
        runs,
        tokens,
        events,
        redactor,
        taskFiles,
        log: (m) => logs.push(m),
      });
    await mk(() => Promise.resolve({ files: [], skipped: 0 })).start(mkRun({ task_ids: [task.id] } as never));
    expect(sent.at(-1)!.run.attachments).toBeUndefined();
    expect(sent.at(-1)!.run.prompt).not.toContain('Files attached');
    await mk(() => Promise.reject(new Error('store down'))).start(mkRun({ task_ids: [task.id] } as never));
    expect(sent.at(-1)!.run.prompt).not.toContain('Files attached');
    expect(logs).toContain('loading the task files for a run failed');
  });
});

describe('warnBefore (task VM-169, derived since VM-1601)', () => {
  it('min(15, a quarter of the limit); 0 = none', () => {
    expect(warnBefore({ max_run_minutes: 120 })).toBe(15);
    expect(warnBefore({ max_run_minutes: 60 })).toBe(15);
    expect(warnBefore({ max_run_minutes: 30 })).toBe(7);
    expect(warnBefore({ max_run_minutes: 2 })).toBe(0);
  });
});

describe('changed paths for the automatic handoff (task VM-170)', () => {
  it('keeps the run.exit changed paths of an ending run for one read', () => {
    const run = mkRun({ status: 'running', started_at: '2026-11-25T18:00:00.000Z' } as never);
    dispatcher.onExit(nodeId, {
      type: 'run.exit',
      run_id: run.id,
      exit_code: null,
      oom: false,
      killed: false,
      at: '2026-11-25T20:00:00.000Z',
      outcome: 'stopped',
      reason: 'timed out after 120 min',
      changed_paths: { workspace: ['src/a.ts'] },
    });
    expect(dispatcher.takeChangedPaths(run.id)).toEqual({ workspace: ['src/a.ts'] });
    expect(dispatcher.takeChangedPaths(run.id)).toBeUndefined();
  });
});

describe('the limit at start (task VM-171)', () => {
  it('stamps the configured limit at dispatch and logs limit and deadline when the session starts', async () => {
    const log = new RunLogService({ repos: mdb.repos });
    const d = new NodeRunDispatcher({
      repos: mdb.repos,
      nodes: {
        startRun: (node, run) => (sent.push({ node, run }), Promise.resolve()),
        stopRun: () => Promise.resolve(true),
      },
      runs,
      tokens,
      runLog: log,
    });
    const run = mkRun();
    await d.start(run);
    expect(mdb.repos.runs.get(run.id)?.stamps.max_run_minutes).toBe(120);
    d.onStatus(nodeId, {
      type: 'run.status',
      run_id: run.id,
      status: 'running',
      at: '2026-11-29T15:33:00.000Z',
      image: null,
    });
    expect(mdb.repos.runLog.list(run.id).map((e) => e.detail)).toContainEqual(
      expect.stringMatching(/^limit 120 min \(config at start\) · ends (2026-11-29 )?17:33 UTC$/),
    );
  });
});

describe('turns and held messages (task VM-172)', () => {
  const exit = {
    type: 'run.exit' as const,
    outcome: 'idle' as const,
    reason: 'answered; the next message resumes the session',
    exit_code: 0,
    oom: false,
    killed: false,
    at: '2026-11-28T10:00:00.000Z',
  };
  let inputs: string[];
  let real: (r: Run, t: string) => Promise<void>;
  const d = () => dispatcher as unknown as { input: (r: Run, t: string) => Promise<void> };
  beforeEach(() => {
    inputs = [];
    real = d().input.bind(dispatcher);
    d().input = (r, t) => {
      inputs.push(t);
      return Promise.resolve();
    };
    runs.setDispatcher(dispatcher);
  });
  afterEach(() => {
    d().input = real;
  });
  const types = (runId: string, type: string) =>
    mdb.repos.events
      .list({ type })
      .filter((e) => e.run_id === runId)
      .sort((a, b) => a.seq - b.seq)
      .map((e) => e.data as Record<string, unknown>);
  const withSession = (extra: Partial<Run>, ref: string) =>
    mdb.repos.runs.update(mkRun(extra).id, { session_ref: ref } as never) as Run;

  it('Claude: held while a turn runs, editable and removable, delivered together in order at the result', async () => {
    const chat = withSession({ mode: 'chat', status: 'running' } as never, 'S1');
    await runs.input(chat, 'first', 'owner');
    expect(inputs).toEqual(['first']);
    expect(runs.isBusy(chat.id)).toBe(true);
    await runs.input(chat, 'second', 'owner');
    await runs.input(chat, 'third', 'controller:01CTRL');
    await runs.input(chat, 'fourth', 'owner');
    expect(inputs).toEqual(['first']);
    const listed = runs.inputs(chat);
    expect(listed.busy).toBe(true);
    expect(listed.items.map((i) => [i.text, i.state])).toEqual([
      ['first', 'delivered'],
      ['second', 'queued'],
      ['third', 'queued'],
      ['fourth', 'queued'],
    ]);
    const [, second, third, fourth] = listed.items;
    expect(types(chat.id, 'run.input').map((e) => e.state)).toEqual(['delivered', 'queued', 'queued', 'queued']);
    // Edit and remove while queued; only the sender or the owner.
    expect(() => runs.editInput(chat, third!.id, 'x', 'controller:OTHER', false)).toThrow(/only its sender/);
    expect(runs.editInput(chat, third!.id, 'third, edited', 'controller:01CTRL', false)).toMatchObject({
      state: 'queued',
      text: 'third, edited',
    });
    expect(runs.removeInput(chat, fourth!.id, 'owner', true)).toMatchObject({
      state: 'dropped',
      drop_reason: 'cancelled',
    });
    // The turn goes on (tool calls), then ends: both go in one message, in order.
    runs.onRunEvents(chat.id, [{ kind: 'tool' }, { kind: 'text' }]);
    expect(inputs).toHaveLength(1);
    runs.onRunEvents(chat.id, [{ kind: 'usage' }, { kind: 'result' }]);
    // One input, the messages separated by a rule line (task VM-1416).
    await vi.waitFor(() => expect(inputs).toEqual(['first', 'second\n\n---\n\nthird, edited']));
    expect(runs.isBusy(chat.id)).toBe(true);
    expect(types(chat.id, 'run.input.delivered').map((e) => [e.input_id, e.group])).toEqual([
      [second!.id, second!.id],
      [third!.id, second!.id],
    ]);
    expect(types(chat.id, 'run.input.dropped')).toEqual([
      expect.objectContaining({ input_id: fourth!.id, reason: 'cancelled' }),
    ]);
    expect(types(chat.id, 'run.input.updated')).toEqual([expect.objectContaining({ text: 'third, edited' })]);
    // Too late to change it now.
    expect(() => runs.editInput(chat, second!.id, 'y', 'owner', true)).toThrow(/delivered already/);
    expect(runs.inputs(chat).items.map((i) => i.state)).toEqual(['delivered', 'dropped', 'delivered', 'delivered']);
    // After the next result an idle-free session takes the next message at once.
    runs.onRunEvents(chat.id, [{ kind: 'result' }]);
    await runs.input(mdb.repos.runs.get(chat.id)!, 'now', 'owner');
    expect(inputs.at(-1)).toBe('now');
  });

  it('three messages queued during a turn go in as one input of the next turn, grouped (task VM-1416)', async () => {
    const chat = withSession({ mode: 'controller', status: 'running' } as never, 'S16');
    await runs.input(chat, 'start', 'owner');
    for (const t of ['a', 'b', 'c']) await runs.input(chat, t, 'owner');
    const queued = runs.inputs(chat).items.filter((i) => i.state === 'queued');
    expect(queued.map((i) => i.text)).toEqual(['a', 'b', 'c']);
    runs.onRunEvents(chat.id, [{ kind: 'text' }, { kind: 'result' }]);
    await vi.waitFor(() => expect(inputs).toEqual(['start', 'a\n\n---\n\nb\n\n---\n\nc']));
    const group = queued[0]!.id;
    expect(types(chat.id, 'run.input.delivered')).toEqual(
      queued.map((q) => expect.objectContaining({ input_id: q.id, together: 3, group })),
    );
    expect(
      runs
        .inputs(chat)
        .items.filter((i) => i.group)
        .map((i) => [i.text, i.state, i.group]),
    ).toEqual([
      ['a', 'delivered', group],
      ['b', 'delivered', group],
      ['c', 'delivered', group],
    ]);
    // A cancelled one never goes in and leaves the queue (its drop says `cancelled`; the chat hides it).
    await runs.input(chat, 'x', 'owner');
    await runs.input(chat, 'y', 'owner');
    const [x] = runs.inputs(chat).items.filter((i) => i.state === 'queued');
    runs.removeInput(chat, x!.id, 'owner', true);
    expect(
      runs
        .inputs(chat)
        .items.filter((i) => i.state === 'queued')
        .map((i) => i.text),
    ).toEqual(['y']);
    runs.onRunEvents(chat.id, [{ kind: 'result' }]);
    await vi.waitFor(() => expect(inputs.at(-1)).toBe('y'));
    // Alone: no group.
    expect(types(chat.id, 'run.input.delivered').at(-1)).not.toHaveProperty('group');
  });

  it('Stop: the reply in progress is interrupted with the session kept; a message meanwhile resumes it (VM-1415)', async () => {
    const chat = withSession({ mode: 'chat', status: 'running' } as never, 'S15');
    await expect(runs.stopTurn(chat, 'owner')).rejects.toMatchObject({ statusCode: 409 });
    await runs.input(chat, 'write a long essay', 'owner');
    await runs.stopTurn(mdb.repos.runs.get(chat.id)!, 'owner');
    expect(stops).toEqual([`${chat.id}:reply stopped by owner (kept)`]);
    expect(types(chat.id, 'run.turn_stopped')).toEqual([expect.objectContaining({ mode: 'chat' })]);
    // Sent right away: held until the node reports the session idle, then it resumes it.
    await runs.input(mdb.repos.runs.get(chat.id)!, 'shorter please', 'owner');
    expect(runs.inputs(chat).items.at(-1)).toMatchObject({ text: 'shorter please', state: 'queued' });
    const before = sent.length;
    runs.idle(mdb.repos.runs.get(chat.id)!, 'reply stopped by owner', `node:${nodeId}`);
    await vi.waitFor(() => expect(sent.length).toBe(before + 1));
    expect(sent.at(-1)!.run).toMatchObject({ prompt: 'shorter please', resume_session: 'S15' });
    expect(inputs).toEqual(['write a long essay']);
    // Not a session: refused.
    const dev = mkRun({ mode: 'dev', status: 'running' } as never);
    await expect(runs.stopTurn(dev, 'owner')).rejects.toMatchObject({ statusCode: 409 });
  });

  it('Edit the last sent message: the reply is stopped, the edited text resumes the session; superseded (VM-1415)', async () => {
    const chat = withSession({ mode: 'controller', status: 'running' } as never, 'S17');
    await runs.input(chat, 'deploy to prod', 'owner');
    const [first] = runs.inputs(chat).items;
    const made = await runs.rerunInput(mdb.repos.runs.get(chat.id)!, first!.id, 'deploy to staging', 'owner', true);
    expect(stops).toEqual([`${chat.id}:reply stopped by owner (kept)`]);
    expect(made).toMatchObject({ state: 'queued', text: editedMessage('deploy to staging') });
    expect(editedMessageOf(made.text)).toEqual({ text: 'deploy to staging', edited: true });
    expect(types(chat.id, 'run.input.superseded')).toEqual([
      expect.objectContaining({ input_id: first!.id, by: made.id, stopped: true }),
    ]);
    expect(types(chat.id, 'run.input').at(-1)).toMatchObject({ input_id: made.id, supersedes: first!.id });
    // Edited again while it waits for the stopped turn: changed in place, still telling the session to drop the answer.
    const queued = await runs.rerunInput(mdb.repos.runs.get(chat.id)!, made.id, 'deploy to staging', 'owner', true);
    expect(queued).toMatchObject({ id: made.id, state: 'queued', text: editedMessage('deploy to staging') });
    const before = sent.length;
    runs.idle(mdb.repos.runs.get(chat.id)!, 'reply stopped by owner', `node:${nodeId}`);
    await vi.waitFor(() => expect(sent.length).toBe(before + 1));
    expect(sent.at(-1)!.run).toMatchObject({ prompt: editedMessage('deploy to staging'), resume_session: 'S17' });
    // Only the last one, only its sender or the owner; a turn already over: no stop, it goes in at once.
    await expect(runs.rerunInput(chat, first!.id, 'x', 'owner', true)).rejects.toMatchObject({ statusCode: 409 });
    await expect(runs.rerunInput(chat, made.id, 'x', 'controller:OTHER', false)).rejects.toMatchObject({
      statusCode: 403,
    });
    mdb.repos.runs.update(chat.id, { status: 'running' } as never);
    runs.onRunEvents(chat.id, [{ kind: 'text' }, { kind: 'result' }]);
    const again = await runs.rerunInput(mdb.repos.runs.get(chat.id)!, made.id, 'deploy nowhere', 'owner', true);
    expect(stops).toHaveLength(1);
    expect(again.state).toBe('delivered');
    expect(inputs.at(-1)).toBe(editedMessage('deploy nowhere'));
    expect(types(chat.id, 'run.input.superseded').at(-1)).toMatchObject({ input_id: made.id, stopped: false });
  });

  it('compaction counts as busy; a session resuming (starting) holds messages too', async () => {
    const chat = withSession({ mode: 'controller', status: 'running' } as never, 'S2');
    runs.onRunEvents(chat.id, [{ kind: 'compacting' }]);
    await runs.input(chat, 'after the compaction', 'owner');
    expect(inputs).toEqual([]);
    runs.onRunEvents(chat.id, [{ kind: 'compaction' }, { kind: 'result' }]);
    await vi.waitFor(() => expect(inputs).toEqual(['after the compaction']));

    const resuming = withSession({ mode: 'chat', status: 'starting' } as never, 'S3');
    await runs.input(resuming, 'while it resumes', 'owner');
    expect(runs.inputs(resuming).items.map((i) => i.state)).toEqual(['queued']);
    mdb.repos.runs.update(resuming.id, { status: 'running' } as never);
    runs.onRunEvents(resuming.id, [{ kind: 'text' }, { kind: 'result' }]);
    await vi.waitFor(() => expect(inputs.at(-1)).toBe('while it resumes'));
  });

  it('Codex: held until the session is idle, then it resumes with them; dropped when the session ends', async () => {
    const codex = withSession(
      { mode: 'controller', status: 'running', provider: 'codex', model: 'gpt-6-luna' } as never,
      'T1',
    );
    await runs.input(codex, 'one', 'owner');
    await runs.input(codex, 'two', 'owner');
    runs.onRunEvents(codex.id, [{ kind: 'result' }]);
    expect(inputs).toEqual([]);
    const before = sent.length;
    dispatcher.onExit(nodeId, { ...exit, run_id: codex.id });
    await vi.waitFor(() => expect(sent.length).toBe(before + 1));
    expect(sent.at(-1)!.run).toMatchObject({ prompt: 'one\n\n---\n\ntwo', resume_session: 'T1' });
    await vi.waitFor(() => expect(types(codex.id, 'run.input.delivered')).toHaveLength(2));

    const ended = withSession({ mode: 'chat', status: 'running', provider: 'codex' } as never, 'T2');
    await runs.input(ended, 'never delivered', 'owner');
    runs.end(ended, 'stopped', 'stopped by owner', 'owner');
    expect(types(ended.id, 'run.input.dropped')).toEqual([expect.objectContaining({ reason: 'session ended' })]);
    expect(runs.inputs(mdb.repos.runs.get(ended.id)!).items).toEqual([
      expect.objectContaining({ text: 'never delivered', state: 'dropped', drop_reason: 'session ended' }),
    ]);
  });
});

describe('sleepAfterMinutes (task VM-957)', () => {
  const config = (controller: number, chat: number) => ({ sessions: { auto_sleep_minutes: { controller, chat } } });
  it('controller and chat sessions use their mode; 0 = never (the longest the node accepts); taken-over runs 30', () => {
    expect(sleepAfterMinutes({ mode: 'controller' }, config(45, 20))).toBe(45);
    expect(sleepAfterMinutes({ mode: 'chat' }, config(45, 20))).toBe(20);
    expect(sleepAfterMinutes({ mode: 'chat' }, config(45, 0))).toBe(7 * 24 * 60);
    expect(sleepAfterMinutes({ mode: 'dev' }, config(45, 20))).toBe(30);
  });
});
