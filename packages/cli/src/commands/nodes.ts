// Node commands (task 30, API.md "Nodes, devices, accounts"). Joining runs on the node: `vibem-node join`.
import type {
  ApiToken,
  Device,
  DevicePatch,
  Node,
  NodeHistory,
  NodeLogLine,
  NodeLogs,
  NodeImagesStatus,
  NodeImagePrebuildResult,
  NodeSystemInfo,
  PackagesUpdateResult,
  RegistryUsage,
} from '@vibem/shared';
import {
  ApiError,
  formatNodeLogLine,
  NODE_LOG_KEEP_LINES,
  NODE_LOG_LEVELS,
  formatNodeSetting,
  NODE_BUILTIN_MOUNTS,
  nodeInstallCommand,
  nodeMountPresence,
  nodeScopeLabel,
  NODE_SETTING_GROUPS,
  NODE_SETTINGS,
  nodeSettingDefaultText,
  parseNodeSettingText,
  reserveExplanation,
} from '@vibem/shared/light';
import { UsageError, type Command } from '../command.js';
import type { Context } from '../context.js';
import { detail, line, oneLine } from '../output.js';
import { execLines, parseStep } from './doctor.js';
import { follow, nextPoll, WAIT_POLL_MS } from './ops.js';
import { timeArg } from './tasks.js';
import { raw } from '../raw.js';

/** A token the global controller created (task VM-437): where the owner finds it; the value never reaches us. */
function sentToInboxLines(
  what: string,
  sent: { id: string; name: string; expires_at: string | null; inbox_item_id: string },
): string[] {
  return [
    line(sent.id, `"${sent.name}" expires ${sent.expires_at ?? 'never'}`),
    `the ${what} went to the owner's inbox (item ${sent.inbox_item_id}); only the owner can read it there`,
  ];
}

/** `vibem node logs` (task VM-470): the stored lines, or -f a live follow that falls back to them. */
async function nodeLogs(ctx: Context): Promise<void> {
  const node = ctx.arg('node') as string;
  const tail = ctx.int('tail', { min: 1, max: NODE_LOG_KEEP_LINES });
  const level = ctx.str('level');
  if (level !== undefined && !(NODE_LOG_LEVELS as readonly string[]).includes(level)) {
    throw new UsageError(`--level must be one of ${NODE_LOG_LEVELS.join(', ')}`, ctx.command);
  }
  const query = {
    ...(tail !== undefined ? { tail: String(tail) } : {}),
    ...(level ? { level } : {}),
  };
  const stored = async () => {
    const r = (await ctx.call('getNodeLogs', { params: { id: node }, query: query as never })) as NodeLogs;
    if (ctx.json) ctx.io.out(JSON.stringify(r, null, 2));
    else for (const l of r.lines) ctx.io.out(formatNodeLogLine(l));
    return r;
  };
  if (!ctx.flag('follow')) {
    const r = await stored();
    if (!ctx.json && r.lines.length === 0) {
      ctx.io.err(r.received_at ? 'no lines of that level' : `no log lines from ${r.node_name} yet`);
    }
    return;
  }
  if (ctx.json) throw new UsageError('--follow prints lines as they come; drop --json', ctx.command);
  const q = new URLSearchParams({ ...query, follow: 'true' });
  let res: Response;
  try {
    res = await raw(ctx, 'GET', `/nodes/${encodeURIComponent(node)}/logs?${q.toString()}`);
  } catch (err) {
    // Not connected or an older node: what it sent last, and why it is not live.
    if (!(err instanceof ApiError) || err.status !== 409) throw err;
    const r = await stored();
    ctx.io.err(`not following: ${err.message}${r.received_at ? ` (last lines received ${r.received_at})` : ''}`);
    return;
  }
  if (!res.body) return;
  const dec = new TextDecoder();
  let rest = '';
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    const parts = (rest + dec.decode(chunk, { stream: true })).split('\n');
    rest = parts.pop() ?? '';
    for (const p of parts) {
      if (!p.trim()) continue;
      try {
        ctx.io.out(formatNodeLogLine(JSON.parse(p) as NodeLogLine));
      } catch {
        ctx.io.out(p);
      }
    }
  }
  ctx.io.err('the follow ended (the node disconnected or the master restarted)');
}

/** Prefixes of a node command's output lines in its job log (`NODE_EXEC_LOG_PREFIX`; the CLI keeps zod out). */
const EXEC_PREFIX = { stdout: 'out| ', stderr: 'err| ' } as const;

/** Words after `--`: one word is a shell line as typed (`"df -h / | tail -1"`), several are quoted for `sh -c`. */
export function shellLine(words: string[]): string {
  if (words.length === 1) return words[0]!;
  return words.map((w) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`)).join(' ');
}

/**
 * Follows a `node.exec` job (task VM-347): prints its output as it arrives — stdout lines to stdout, stderr lines and
 * the platform's own lines to stderr — and exits with the command's exit code (1 when it did not run or was killed).
 * With --json, prints the finished job.
 */
export async function streamExec(ctx: Context, jobId: string, timeoutS: number): Promise<number> {
  const sleep = ctx.io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = ctx.io.now ?? Date.now;
  const deadline = now() + timeoutS * 1000;
  let seq = 0;
  let interval = WAIT_POLL_MS;
  const drain = async () => {
    for (;;) {
      const page = await ctx.call('listJobLogs', {
        params: { id: jobId },
        query: { limit: 500, filter: { seq: { gt: String(seq) } } } as never,
      });
      for (const l of page.items) {
        seq = Math.max(seq, l.seq);
        if (ctx.json) continue;
        if (l.line.startsWith(EXEC_PREFIX.stdout)) ctx.io.out(l.line.slice(EXEC_PREFIX.stdout.length));
        else if (l.line.startsWith(EXEC_PREFIX.stderr)) ctx.io.err(l.line.slice(EXEC_PREFIX.stderr.length));
        // Job bookkeeping ("attempt 1/1 started") is noise here; the command line and the outcome are not.
        else if (!/^attempt \d+/.test(l.line)) ctx.io.err(`vibem: ${l.line}`);
      }
      if (page.items.length === 0 || !page.next_cursor) return;
    }
  };
  for (;;) {
    const job = await ctx.call('getJob', { params: { id: jobId } });
    await drain();
    if (job.status === 'succeeded' || job.status === 'failed' || job.status === 'cancelled') {
      if (ctx.json) ctx.print(job, () => []);
      else if (job.status !== 'succeeded') ctx.io.err(`vibem: ${job.status}: ${oneLine(job.error ?? '', 300)}`);
      const code = (job.result as { exit_code?: number | null } | null)?.exit_code;
      return job.status === 'succeeded' ? 0 : typeof code === 'number' && code > 0 ? Math.min(code, 255) : 1;
    }
    if (now() >= deadline) {
      ctx.io.err(`vibem: job ${jobId} is still ${job.status} (vibem job logs ${jobId}; vibem job cancel ${jobId})`);
      return 1;
    }
    // From 1 s up to 5 s (VM-1562): each round is two requests, and a long command must not burn a run's guard.
    await sleep(interval);
    interval = nextPoll(interval);
  }
}

/** `vibem node update-packages` lines (task VM-489): what each step did and the OS updates still pending. */
export function packagesUpdateLines(r: PackagesUpdateResult): string[] {
  const out: string[] = [`${r.node_name}:`];
  if (r.tools.ran) {
    if (r.tools.error) out.push(`  tools: ${oneLine(r.tools.error, 300)}`);
    for (const t of r.tools.updated) out.push(`  ✓ ${t.name} ${t.from ?? 'none'} → ${t.to}`);
    for (const t of r.tools.failed)
      out.push(`  ✗ ${t.name}${t.latest ? ` ${t.latest}` : ''}: ${oneLine(t.error, 200)}`);
    if (r.tools.up_to_date.length) out.push(`  up to date: ${r.tools.up_to_date.join(', ')}`);
  }
  if (r.nix.ran) {
    if (r.nix.error) out.push(`  nix: ${oneLine(r.nix.error, 300)}`);
    else if (r.nix.nothing) out.push('  nix: no packages wanted');
    else {
      out.push(
        `  nix${r.nix.revision ? ` @ ${r.nix.revision.slice(0, 12)}` : ''}: ${r.nix.installed.length ? `installed ${r.nix.installed.join(', ')}` : 'up to date'}${r.nix.removed.length ? `; removed ${r.nix.removed.join(', ')}` : ''}`,
      );
      for (const f of r.nix.failed) out.push(`  ✗ nix ${f.attr}: ${oneLine(f.error, 200)}`);
    }
  }
  return out;
}

/** The OS updates a node reports (task VM-489): listed only; applying them goes through an approved plan. */
export function osUpdateLines(r: Pick<PackagesUpdateResult, 'node_name' | 'os'>): string[] {
  if (r.os.pending === null) return [`  OS: ${r.node_name} has not reported pending OS updates yet`];
  if (r.os.pending === 0) return ['  OS: no updates pending'];
  return [
    `  OS: ${r.os.pending} update(s) pending (${r.os.security} security)${r.os.reboot_required ? ', reboot required' : ''}`,
    ...r.os.packages.slice(0, 50).map((p) => `    ${p}`),
    `    apply them as an approved plan: vibem node update ${r.node_name} --reason … --downtime … --step "<title>=<command>"`,
  ];
}

/** Follow the packages_update jobs until they end; print each result. */
async function followPackageJobs(ctx: Context, ids: string[], timeoutS: number, os: boolean): Promise<number> {
  const sleep = ctx.io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = ctx.io.now ?? Date.now;
  const deadline = now() + timeoutS * 1000;
  const pending = new Set(ids);
  const done: Awaited<ReturnType<typeof getJob>>[] = [];
  async function getJob(id: string) {
    return ctx.call('getJob', { params: { id } });
  }
  while (pending.size) {
    for (const id of [...pending]) {
      const job = await getJob(id);
      if (job.status === 'succeeded' || job.status === 'failed' || job.status === 'cancelled') {
        pending.delete(id);
        done.push(job);
      }
    }
    if (!pending.size) break;
    if (now() >= deadline) {
      ctx.io.err(`vibem: still running: ${[...pending].join(', ')} (vibem job show <id>)`);
      return 1;
    }
    await sleep(1000);
  }
  let failed = false;
  ctx.print(done, () =>
    done.flatMap((job) => {
      const r = job.result as PackagesUpdateResult | null;
      if (job.status !== 'succeeded' || !r) {
        failed = true;
        return [`${job.node_id ?? job.id}: ${job.status}${job.error ? `: ${oneLine(job.error, 300)}` : ''}`];
      }
      if (r.tools.failed.length || r.nix.failed.length || r.tools.error || r.nix.error) failed = true;
      return [...packagesUpdateLines(r), ...(os ? osUpdateLines(r) : [])];
    }),
  );
  return failed ? 1 : 0;
}

/** `vibem registry usage` lines (task VM-317): one per project, then the total and the last cleanup. */
export function registryUsageLines(u: RegistryUsage): string[] {
  const mb = (b: number) => `${(b / 1_000_000).toFixed(1)} MB`;
  if (!u.configured) return [`not configured: ${u.message ?? u.reason ?? 'no registry'}`];
  const out = u.projects.map((p) =>
    line(
      p.slug,
      `${p.images} image(s)`,
      `${p.versions} version(s)`,
      mb(p.size_bytes),
      p.beyond_policy ? `${p.beyond_policy} beyond policy (${mb(p.beyond_policy_bytes)})` : '',
      p.registry,
    ),
  );
  out.push(`total ${mb(u.total_bytes)} · keeps ${u.keep} per image · measured ${u.checked_at}`);
  if (u.error) out.push(`error: ${oneLine(u.error, 300)}`);
  const c = u.last_cleanup;
  if (c) {
    out.push(
      `last cleanup ${c.id} ${c.status} ${c.ended_at ?? c.created_at}` +
        (c.deleted !== null ? ` · ${c.deleted} deleted, ${mb(c.freed_bytes ?? 0)} freed` : '') +
        (c.error ? ` · ${oneLine(c.error, 200)}` : ''),
    );
  }
  return out;
}

/** `vibem node show` update line (task VM-448). */
export function updateLine(u: NonNullable<Node['update']>): string {
  const parts = [
    u.node ? `node ${u.node.from} → ${u.node.to}` : null,
    u.run_image ? `run image ${u.run_image.from ?? 'none'} → ${u.run_image.to}` : null,
  ].filter(Boolean);
  const job = u.job ? ` · last update job ${u.job.id} ${u.job.status}` : '';
  return u.available
    ? `available: ${parts.join(', ') || u.reason} (${u.reason}; vibem node update)${job}`
    : `${u.reason}${job}`;
}

/** Default `--wait` limit of `vibem node image build`: a cold build on a small board takes tens of minutes. */
const IMAGE_BUILD_WAIT_S = 3600;

/** `vibem node image build --all-arches` (task VM-553): one line per target and architecture. */
export function prebuildLines(res: NodeImagePrebuildResult): string[] {
  if (res.skipped) return [`nothing to build: ${res.skipped}`];
  if (!res.items.length) return ['no joined node of another architecture: nothing to build'];
  const out = res.items.map((i) =>
    line(
      i.image,
      i.state.replace('_', ' '),
      i.node_name ? `on ${i.node_name}` : '',
      i.job_id ? `job ${i.job_id}` : '',
      i.reason ? oneLine(i.reason, 160) : '',
    ),
  );
  const queued = res.items.filter((i) => i.state === 'queued').length;
  out.push(
    `${queued} build${queued === 1 ? '' : 's'} queued (vibem job ls; vibem node image ls)` +
      (res.automatic ? '' : ' — automatic prebuild after a deploy is off (registry.prebuild_node_images)'),
  );
  return out;
}

/** `vibem node image ls` lines (task VM-279). */
export function nodeImageLines(res: NodeImagesStatus): string[] {
  const mb = (b: number | null) => (b === null ? '' : `${Math.round(b / 1_000_000)} MB`);
  const out = res.configured
    ? [
        `${res.repository}:${res.version}  manifest ${res.manifest.state === 'older' ? 'older build' : res.manifest.state}${res.manifest.error ? `: ${oneLine(res.manifest.error, 160)}` : ''}`,
      ]
    : [`no usable registry (${res.reason}): ${oneLine(res.message ?? '', 200)} — vibemachine ${res.version}`];
  // The master's build (VM-533): "current" means an image of exactly this commit.
  if (res.build)
    out.push(`master build ${res.build}${res.build.endsWith('+unknown') ? ': no commit, nothing is current' : ''}`);
  for (const a of res.arches) {
    const job = a.job;
    out.push(
      line(
        a.arch,
        // Only a moving alias of another build is there (VM-533): never "current".
        a.state === 'older' ? `older build (${a.commit ?? 'unknown'})` : a.state,
        a.digest ? `${a.digest.slice(0, 19)}…` : '',
        mb(a.size_bytes),
        a.built_on ? `built on ${a.built_on}` : '',
        a.error ? oneLine(a.error, 160) : '',
        job && (a.state === 'building' || a.state === 'failed')
          ? `job ${job.id}${job.node_name ? ` on ${job.node_name}` : ''}`
          : '',
        a.state === 'missing' || a.state === 'failed' || a.state === 'older'
          ? a.nodes.length
            ? `build: vibem node image build ${a.nodes[0]!.name}`
            : 'no node of this arch'
          : '',
      ),
    );
  }
  return out;
}

/** The result lines of a finished `node.image_build` job (result shape: `NodeImageBuildResult` + node, registry). */
export function imageBuildLines(result: Record<string, unknown> | null): string[] {
  if (!result || typeof result.image !== 'string') return [];
  const r = result as {
    image: string;
    pushed?: boolean;
    digest?: string | null;
    build_ms?: number;
    push_ms?: number | null;
    manifest?: { status: string; image: string | null; reason: string | null };
  };
  const s = (ms: number | null | undefined) => (typeof ms === 'number' ? `${Math.round(ms / 1000)} s` : '');
  const out = [
    line(
      r.pushed ? 'pushed' : 'built',
      r.image,
      r.digest ?? '',
      `build ${s(r.build_ms)}`,
      r.pushed && r.push_ms != null ? `push ${s(r.push_ms)}` : '',
    ),
  ];
  const m = r.manifest;
  if (m && m.status !== 'not_requested') {
    out.push(line(`manifest ${m.status}`, m.image ?? '', m.reason ? oneLine(m.reason, 200) : ''));
  }
  return out;
}

/** `5s ago` style age of a heartbeat. */
function age(at: string | undefined, now = Date.now()): string {
  if (!at) return 'no heartbeat';
  const s = Math.max(0, Math.round((now - Date.parse(at)) / 1000));
  if (s < 120) return `${s}s ago`;
  if (s < 7200) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}

/** `cpus 3, memory 5120 MB, disk 437 GB, pids 8192` (unknown amounts left out). */
/**
 * `linux/arm64 (native), linux/amd64 (QEMU)` or `linux/arm64 (native) · no emulation: …` (task VM-509): what
 * containers the node runs, so a run does not guess (`vibem node show $VIBEM_NODE`).
 */
export function platformsText(p: NonNullable<NodeSystemInfo['platforms']>): string {
  const list = [`${p.native} (native)`, ...p.emulated.map((x) => `${x} (QEMU)`)].join(', ');
  const what =
    p.source === 'unknown' && !p.emulated.length ? ' · emulation unknown' : p.emulated.length ? '' : ' · no emulation';
  return `${list}${what}${p.note ? `: ${p.note}` : ''} · checked ${p.checked_at}`;
}

/** `vibem node show` lines from the heartbeat's system facts (task VM-133); none from older nodes. */
function systemLines(sys: NodeSystemInfo | undefined): [string, string | undefined][] {
  if (!sys) return [];
  const mb = (n: number) => (n >= 1024 ? `${Math.round(n / 102.4) / 10} GB` : `${Math.round(n)} MB`);
  const d = sys.docker;
  return [
    [
      'system',
      `${sys.hostname} · ${sys.os.name ?? 'unknown OS'} · kernel ${sys.os.kernel} · up ${Math.round(sys.uptime_s / 3600)} h`,
    ],
    ['cpu model', `${sys.cpu.model ?? 'unknown'} · ${sys.cpu.cores} cores · ${sys.os.arch}`],
    ['swap', sys.swap && sys.swap.total_mb > 0 ? `${mb(sys.swap.free_mb)} of ${mb(sys.swap.total_mb)} free` : 'none'],
    ['mounts', sys.mounts.map((m) => `${m.path} ${m.fs} ${mb(m.free_mb)}/${mb(m.total_mb)} free`).join('; ') || 'none'],
    [
      'docker',
      d
        ? `${d.version ?? '?'} · ${d.storage_driver ?? '?'} · ${d.root_dir ?? '?'} · cgroup v${d.cgroup_version ?? '?'} ${d.cgroup_driver ?? ''}${d.rootless ? ' · rootless' : ''} · runtimes ${d.runtimes.join(',') || '-'}`
        : 'not reachable',
    ],
    [
      'host',
      `systemd ${sys.host.systemd ?? 'none'} · host runtime ${sys.host.host_runtime ?? '?'} · ${sys.host.in_container ? 'in a container' : 'on the host'}`,
    ],
    ['network', sys.network.addresses.map((a) => `${a.address} (${a.iface})`).join(', ') || 'none'],
    ['master', sys.network.master_url ?? undefined],
    ['data dir', sys.vibem.data_dir ?? undefined],
    // Container platforms, native + QEMU-emulated (task VM-509); absent from older nodes.
    ['platforms', sys.platforms ? platformsText(sys.platforms) : 'not reported (older node)'],
    // Pending OS updates of the host (task VM-37).
    [
      'updates',
      sys.updates
        ? sys.updates.source === 'unavailable'
          ? `not checked: ${sys.updates.error ?? 'unavailable'}`
          : `${sys.updates.count ? `${sys.updates.count} pending${sys.updates.security ? ` (${sys.updates.security} security)` : ''}` : 'up to date'}${sys.updates.reboot_required ? ' · reboot required' : ''} · ${sys.updates.manager ?? 'no package manager'}, checked ${sys.updates.checked_at}`
        : undefined,
    ],
  ];
}

function amounts(a: { cpus: number | null; memory_mb: number | null; disk_gb: number | null; pids?: number | null }) {
  const parts = [
    a.cpus !== null ? `cpus ${a.cpus}` : '',
    a.memory_mb !== null ? `memory ${a.memory_mb} MB` : '',
    a.disk_gb !== null ? `disk ${a.disk_gb} GB` : '',
    a.pids !== undefined && a.pids !== null ? `pids ${a.pids}` : '',
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'unknown (no heartbeat yet)';
}

/** `vibem node set --help` after the options: every node setting by group with its default (task VM-134). */
function settingsHelp(): string[] {
  const out = ['settings (--set key=value; changes apply to new runs and placement; "default" resets):'];
  for (const group of NODE_SETTING_GROUPS) {
    out.push('', `  ${group}:`);
    for (const m of NODE_SETTINGS.filter((s) => s.group === group)) {
      const kind = m.options ? m.options.join('|') : m.type === 'status' ? 'vibem node cordon|uncordon|drain' : m.type;
      out.push(`    ${m.key}  (${kind}; default ${nodeSettingDefaultText(m)})`, `        ${m.description}`);
    }
  }
  return out;
}

/** `vibem node settings` lines: per group, key = effective value, the default and whether the owner set it. */
function settingsLines(n: Node): string[] {
  const set = new Set([
    ...Object.keys(n.settings ?? {}),
    ...Object.entries(n.resources).flatMap(([section, v]) =>
      Object.keys(v ?? {}).map((k) => `${section === 'limits_per_run_max' ? 'per_run_max' : section}.${k}`),
    ),
  ]);
  const out: string[] = [];
  for (const group of NODE_SETTING_GROUPS) {
    out.push(`${group}:`);
    for (const m of NODE_SETTINGS.filter((s) => s.group === group)) {
      const value = formatNodeSetting(m, n.effective_settings?.[m.key]);
      out.push(
        line(`  ${m.key}`, value, set.has(m.key) ? 'set' : '', `default ${oneLine(nodeSettingDefaultText(m), 60)}`),
      );
    }
  }
  return out;
}

/** Keys per option: pids is allocatable-only (the master rejects it for reserve and per-run max). */
const RESOURCE_KEYS: Record<string, readonly string[]> = {
  allocatable: ['cpus', 'memory_mb', 'disk_gb', 'pids'],
  reserve: ['cpus', 'memory_mb', 'disk_gb'],
  'per-run-max': ['cpus', 'memory_mb', 'disk_gb'],
};

/** `cpus=3,memory_mb=5120` → `{cpus: 3, memory_mb: 5120}`; `key=default` → null (back to the default). */
function resourceOpt(ctx: Context, name: string): Record<string, number | null> | undefined {
  const raw = ctx.str(name);
  if (raw === undefined) return undefined;
  const keys = RESOURCE_KEYS[name] ?? [];
  const out: Record<string, number | null> = {};
  for (const part of raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)) {
    const [k, v] = part.split('=');
    if (!k || v === undefined || !keys.includes(k)) {
      throw new UsageError(`--${name}: expected key=value with keys ${keys.join(', ')}`, ctx.command);
    }
    if (v === 'default') out[k] = null;
    else if (Number.isFinite(Number(v)) && Number(v) >= 0) out[k] = Number(v);
    else throw new UsageError(`--${name}: ${k} must be a non-negative number or "default"`, ctx.command);
  }
  return out;
}

const num = (v: number | null, digits = 0) => (v === null ? '-' : v.toFixed(digits));

/** `vibem node history` rows (task VM-807): one per bucket, oldest first. */
function historyLines(h: NodeHistory): string[] {
  if (h.samples.length === 0) return [`no history since ${h.since} (by ${h.by})`];
  const rows = h.samples.map((s) => [
    s.at.slice(0, 16).replace('T', ' '),
    num(s.cpu_pct),
    num(s.load1, 2),
    s.memory_used_mb === null ? '-' : `${num(s.memory_used_mb)}/${num(s.memory_total_mb)}`,
    s.disk_used_mb === null
      ? '-'
      : `${num(s.disk_used_mb / 1024, 1)}/${num(s.disk_total_mb === null ? null : s.disk_total_mb / 1024, 1)}`,
    num(s.temperature_max),
    num(s.agent_rss_mb),
  ]);
  const head = ['time', 'cpu %', 'load', 'memory MB', 'disk GB', 'temp °C', 'agent RSS MB'];
  const width = head.map((t, i) => Math.max(t.length, ...rows.map((r) => r[i]!.length)));
  const fmt = (r: string[]) =>
    r
      .map((c, i) => c.padEnd(width[i]!))
      .join('  ')
      .trimEnd();
  return [`by ${h.by} since ${h.since}`, fmt(head), ...rows.map(fmt)];
}

function nodeLine(n: Node): string {
  const hb = n.last_heartbeat;
  return line(
    n.name,
    n.status,
    n.arch,
    // The build it runs (VM-533): `0.4.0+3ecb144f`; the bare version while it is not connected.
    n.build ?? n.vibem_version,
    hb?.cpu !== undefined ? `cpu ${hb.cpu}%` : '',
    hb?.ram ? `ram ${hb.ram.free_mb}/${hb.ram.total_mb}MB free` : '',
    hb?.temperature !== undefined && hb.temperature !== null ? `${hb.temperature}°C` : '',
    `beat ${age(hb?.at)}`,
    // The most serious problem (task VM-469).
    n.problems?.[0] ? `! ${n.problems[0].title}${n.problems.length > 1 ? ` (+${n.problems.length - 1})` : ''}` : '',
  );
}

/**
 * `--projects alpha,beta` / `all` / `none` (task VM-39): the projects whose runs may use a device — a list replaces
 * `allowed_projects` (and clears `all_projects`), `all` = every project, `none` = no project.
 */
export function deviceProjectsPatch(
  values: string[],
  ctx?: Context,
): Pick<DevicePatch, 'allowed_projects' | 'all_projects'> {
  const list = values
    .flatMap((v) => v.split(','))
    .map((v) => v.trim())
    .filter(Boolean);
  if (list.length === 0) return {};
  const special = list.filter((v) => v === 'all' || v === 'none');
  if (special.length && list.length > 1) {
    throw new UsageError('--projects: all or none alone, or a list of projects', ctx?.command);
  }
  if (list[0] === 'all') return { all_projects: true };
  if (list[0] === 'none') return { all_projects: false, allowed_projects: [] };
  return { all_projects: false, allowed_projects: [...new Set(list)] };
}

export const nodeCommands: Command[] = [
  {
    path: ['node', 'ls'],
    summary: 'list nodes with status and their last heartbeat',
    list: true,
    async run(ctx) {
      await ctx.list((query) => ctx.call('listNodes', { query: query as never }), nodeLine);
    },
  },
  {
    path: ['node', 'history'],
    summary:
      'resource history of a node: CPU, load, memory, disk, temperature and agent memory per bucket, oldest first',
    args: [{ name: 'node', required: true }],
    options: {
      since: { type: 'string', value: '<iso|10m|2h|1d>', description: 'start of the range (default 24 h ago)' },
      by: { type: 'string', value: '<1m|15m>', description: 'bucket size (default 1m within 24 h, else 15m)' },
    },
    async run(ctx) {
      const by = ctx.str('by');
      if (by !== undefined && by !== '1m' && by !== '15m') throw new UsageError('--by must be 1m or 15m', ctx.command);
      const since = timeArg(ctx, 'since');
      const h = await ctx.call('getNodeHistory', {
        params: { id: ctx.arg('node') as string },
        query: { ...(since ? { since } : {}), ...(by ? { by } : {}) },
      });
      ctx.print(h, () => historyLines(h));
    },
  },
  {
    path: ['node', 'show'],
    summary: 'show a node (ULID or name)',
    args: [{ name: 'node', required: true }],
    async run(ctx) {
      const n = await ctx.call('getNode', { params: { id: ctx.arg('node') as string } });
      ctx.renamedHint('node', ctx.arg('node') as string, n.name);
      const hb = n.last_heartbeat;
      ctx.print(n, () =>
        detail([
          ['node', `${oneLine(n.name)} (${n.id})`],
          ['status', n.status === 'cordoned' && n.cordon_reason ? `cordoned (${n.cordon_reason})` : n.status],
          // What is wrong, most serious first (task VM-469).
          [
            'problems',
            (n.problems ?? []).length
              ? n
                  .problems!.map(
                    (p) =>
                      `${p.severity.toUpperCase()} ${p.title}${p.since ? ` (since ${p.since})` : ''}: ${p.message}${p.fix ? ` → vibem node ${p.fix.action} ${n.name}` : ''}`,
                  )
                  .join('\n')
              : undefined,
          ],
          ['arch', n.arch],
          ['vibem version', n.build ?? n.vibem_version],
          // Auto-update (task VM-438): channel, the build it runs, the target and why.
          [
            'auto-update',
            n.auto_update
              ? `${n.auto_update.channel}${n.auto_update.current.commit ? ` · runs ${n.auto_update.current.commit.slice(0, 8)}` : ''}${n.auto_update.target ? ` · target ${n.auto_update.target.version} (${n.auto_update.target.commit.slice(0, 8)})` : ''} · ${n.auto_update.update_available ? 'update available: ' : ''}${n.auto_update.reason}`
              : undefined,
          ],
          // Manual update (task VM-448): what `vibem node update` would do.
          ['update', n.update ? updateLine(n.update) : undefined],
          ['version', n.version],
          ['labels', Object.entries(n.labels).map(([k, v]) => `${k}=${v}`)],
          ['taints', n.taints],
          [
            'capacity',
            `max ${n.capacity.max_runs} run${n.capacity.max_runs === 1 ? '' : 's'}, min free RAM ${n.capacity.min_free_ram_mb} MB, max ${n.capacity.max_temp_c} °C`,
          ],
          ['last heartbeat', hb?.at ? `${hb.at} (${age(hb.at)})` : 'none'],
          ['cpu', hb?.cpu !== undefined ? `${hb.cpu}%` : undefined],
          ['load', hb?.load?.join(' ')],
          ['ram', hb?.ram ? `${hb.ram.free_mb} of ${hb.ram.total_mb} MB free` : undefined],
          ['disk', hb?.disk ? `${hb.disk.free_mb} of ${hb.disk.total_mb} MB free` : undefined],
          ['temperature', hb?.temperature ?? undefined],
          ['running runs', hb?.running_runs],
          ...systemLines(hb?.system as NodeSystemInfo | undefined),
          ['totals', amounts(n.effective_resources.totals)],
          ['reserve', `${amounts(n.effective_resources.reserve)} (${reserveExplanation(n.resources)})`],
          ['allocatable', amounts(n.effective_resources.allocatable)],
          ['per-run max', `${amounts(n.effective_resources.limits_per_run_max)} (runs without a set limit get it)`],
          ['requested', requestedLine(n)],
          ['memory counted', memoryCountedLine(n)],
          ['runs', runLines(n)],
          ['vibem disk', diskLine(n)],
          ['warnings', n.effective_resources.warnings],
          ['devices', n.devices.map((d) => `${d.kind} ${d.label || d.id}`)],
          [
            'mounts',
            (n.mounts ?? []).map(
              (m) => `${m.source} → ${m.target}${m.required ? ' (required)' : ''}: ${presenceText(n, m.source)}`,
            ),
          ],
          // Read-only (VM-257): the owner's deploy-targets.json on the node, as its hello listed it.
          [
            'deploy targets',
            n.deploy_targets
              ? [
                  ...(n.deploy_targets.names.length ? [n.deploy_targets.names.join(', ')] : ['none']),
                  ...n.deploy_targets.refused.map((r) => `refused ${r.name}: ${r.reason}`),
                ]
              : 'unknown (not connected)',
          ],
        ]),
      );
    },
  },
  {
    path: ['node', 'logs'],
    summary:
      "the node agent's own log (last 200 lines, redacted; also of a disconnected or cordoned node: what it sent last); -f follows it live (task VM-470)",
    args: [{ name: 'node', required: true }],
    options: {
      tail: { type: 'string', value: '<n>', description: `last n lines (default 200, max ${NODE_LOG_KEEP_LINES})` },
      level: {
        type: 'string',
        value: '<level>',
        description: `only lines of this level or worse: ${NODE_LOG_LEVELS.join(', ')}`,
      },
      follow: {
        type: 'boolean',
        short: 'f',
        description: 'keep printing new lines (Ctrl-C ends); a node that cannot be followed prints its stored lines',
      },
    },
    run: nodeLogs,
  },
  {
    path: ['node', 'cordon'],
    summary: 'cordon a node: no new runs, active runs go on; stays until `vibem node uncordon` (task VM-450)',
    args: [{ name: 'node', required: true }],
    async run(ctx) {
      const n = await ctx.call('cordonNode', { params: { id: ctx.arg('node') as string } });
      ctx.print(n, () => [`${n.name}: ${n.status}${n.cordon_reason ? ` (${n.cordon_reason})` : ''}`]);
    },
  },
  {
    path: ['node', 'drain'],
    summary:
      'drain a node: no new runs, its active runs finish; draining until they ended, then cordoned until `vibem node uncordon` (task VM-5)',
    args: [{ name: 'node', required: true }],
    options: {
      wait: {
        type: 'string',
        value: '<s>',
        description: 'wait up to this many seconds for the active runs to end (exit 1 if still draining)',
      },
    },
    async run(ctx) {
      const id = ctx.arg('node') as string;
      const wait = ctx.int('wait', { min: 0, max: 86_400 }) ?? 0;
      const state = (n: Node) =>
        n.status === 'draining'
          ? `${n.name}: draining — ${n.runs_resources?.active_runs ?? '?'} active run(s) left`
          : `${n.name}: ${n.status}${n.cordon_reason ? ` (${n.cordon_reason})` : ''}`;
      let n = await ctx.call('drainNode', { params: { id } });
      const sleep = ctx.io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
      // Counted in slept time (the master finishes a drain within its 10 s sweep).
      for (let waited = 0; n.status === 'draining' && waited < wait * 1000;) {
        const step = Math.min(5000, wait * 1000 - waited);
        await sleep(step);
        waited += step;
        n = await ctx.call('getNode', { params: { id } });
      }
      ctx.print(n, () => [state(n)]);
      return wait > 0 && n.status === 'draining' ? 1 : 0;
    },
  },
  {
    path: ['node', 'exec'],
    summary:
      "run a shell command on a node and stream its output — as the node's own user (no root), or --as host = root on the machine where the owner allowed it (controllers: the owner approves each): vibem node exec pi -- df -h /",
    args: [
      { name: 'node', required: true },
      { name: 'command', required: true, rest: true },
    ],
    approvalWaitOption: 'wait',
    options: {
      as: { type: 'string', value: '<node|host>', description: "node (default) = the node's user; host = root" },
      timeout: { type: 'string', value: '<s>', description: 'seconds before it is killed (default 60, max 600)' },
      memory: { type: 'string', value: '<mb>', description: 'memory cap in MB (default 512, max 4096)' },
      cwd: { type: 'string', value: '<dir>', description: "working directory (default the user's home)" },
      detach: { type: 'boolean', description: 'only start it: print the job id (vibem job logs <id>)' },
      wait: {
        type: 'string',
        value: '<s>',
        description:
          "controllers, --as host: wait up to <s> s for the owner's approval, then stream the output (default 120; 0 = do not wait; same as --approval-wait)",
      },
    },
    async run(ctx) {
      const as = ctx.str('as') ?? 'node';
      if (as !== 'node' && as !== 'host') throw new UsageError('--as must be node or host');
      const timeout = ctx.int('timeout', { min: 1, max: 600 });
      const memory = ctx.int('memory', { min: 16, max: 4096 });
      const cwd = ctx.str('cwd');
      const accepted = await ctx.call('execNode', {
        params: { id: ctx.arg('node') as string },
        body: {
          command: shellLine(ctx.args.command as string[]),
          as,
          ...(timeout ? { timeout_s: timeout } : {}),
          ...(memory ? { memory_mb: memory } : {}),
          ...(cwd ? { cwd } : {}),
        },
      });
      if (ctx.flag('detach')) {
        ctx.print(accepted, () => [
          `${accepted.job_id}  started (vibem job logs ${accepted.job_id}; vibem job cancel)`,
        ]);
        return 0;
      }
      return streamExec(ctx, accepted.job_id, (timeout ?? 60) + 90);
    },
  },
  {
    path: ['node', 'uncordon'],
    summary:
      'uncordon a node whatever cordoned it (owner, protocol mismatch, an update, a drain) or end a drain: it takes runs again',
    args: [{ name: 'node', required: true }],
    async run(ctx) {
      const n = await ctx.call('uncordonNode', { params: { id: ctx.arg('node') as string } });
      ctx.print(n, () => [`${n.name}: ${n.status}`]);
    },
  },
  {
    path: ['node', 'wipe-accounts'],
    summary: "remove a node's local account logins (accounts in use by a session are kept and listed as busy)",
    args: [{ name: 'node', required: true }],
    async run(ctx) {
      const res = await ctx.call('wipeNodeAccounts', { params: { id: ctx.arg('node') as string } });
      ctx.print(res, () => [
        `${res.node_name}: removed ${res.removed.length ? res.removed.join(', ') : 'nothing'}`,
        ...(res.busy.length ? [`busy (in use, kept): ${res.busy.join(', ')}`] : []),
      ]);
    },
  },
  {
    path: ['node', 'update'],
    summary:
      "update the node to the master's image as a job (images via the registry, drain, self-replace, smoke; also a node " +
      'cordoned for a protocol mismatch, task VM-448); with --step: apply an OS update plan as root through a probe ' +
      '(controllers: the owner approves it; the probe is removed afterwards)',
    args: [{ name: 'node', required: true }],
    options: {
      force: {
        type: 'boolean',
        description: 'image update: even when nothing differs, and without waiting for active runs (they are lost)',
      },
      wait: { type: 'boolean', short: 'w', description: 'image update: follow the job until it ends' },
      timeout: { type: 'string', value: '<s>', description: 'with --wait: give up after this long (default 3600)' },
      reason: { type: 'string', value: '<text>', description: 'what is updated and why (required)' },
      downtime: {
        type: 'string',
        value: '<text>',
        description: 'expected downtime as the owner reads it, e.g. "none" or "reboot, ~3 min" (required)',
      },
      step: {
        type: 'string',
        multiple: true,
        value: '<title=command>',
        description: 'a step, in order (repeat); SSH/VPN/network/disk/bootloader steps go in a plan of their own',
      },
      'drain-wait': {
        type: 'string',
        value: '<s>',
        description: 'with runs active on the node: wait up to this long for them to end (default 0, max 1800)',
      },
    },
    async run(ctx) {
      const reason = ctx.str('reason');
      const downtime = ctx.str('downtime');
      if (!reason && !downtime && !ctx.strs('step').length) {
        // The node image update (task VM-448).
        const timeout = ctx.int('timeout', { min: 10, max: 4 * 3600 });
        if (timeout !== undefined && !ctx.flag('wait')) throw new UsageError('--timeout needs --wait', ctx.command);
        const accepted = await ctx.call('updateNodeImage', {
          params: { id: ctx.arg('node') as string },
          body: ctx.flag('force') ? { force: true } : {},
        });
        const id = accepted.job_id;
        if (!ctx.flag('wait')) {
          ctx.print(accepted, () => [
            `${id}  queued ${accepted.job.kind} (vibem job show ${id}; vibem job logs ${id}; --wait to follow)`,
          ]);
          return;
        }
        if (!ctx.json) ctx.out(`${id}  queued ${accepted.job.kind}`);
        return follow(ctx, accepted.job, { timeoutS: timeout ?? 3600 });
      }
      if (!reason || !downtime) throw new UsageError('--reason and --downtime are required');
      const steps = ctx.strs('step').map(parseStep);
      if (!steps.length) throw new UsageError('give at least one --step "<title>=<command>"');
      const wait = ctx.int('drain-wait', { min: 0, max: 1800 });
      const res = await ctx.call('updateNode', {
        params: { id: ctx.arg('node') as string },
        body: { reason, downtime, steps, ...(wait ? { drain_wait_s: wait } : {}) },
      });
      ctx.print(res, () => [
        ...res.steps.map(
          (s) =>
            `${s.status === 'ok' ? '✓' : s.status === 'failed' ? '✗' : '-'} ${s.title}  ${s.command}${s.result && !s.result.ok ? `\n  ${execLines(s.result).join('\n  ')}` : ''}`,
        ),
        res.updates_after
          ? `pending updates now: ${res.updates_after.count} (${res.updates_after.security} security)${res.updates_after.reboot_required ? ', reboot required' : ''}`
          : 'pending updates now: unknown',
        res.probe_removed
          ? 'probe removed: no root access stays on the machine'
          : 'probe NOT removed — check Nodes → Machines',
      ]);
      return res.ok ? 0 : 1;
    },
  },
  {
    path: ['node', 'update-packages'],
    summary:
      'update packages on a node or every node (task VM-489): catalog tools to their latest versions (smoke-tested) ' +
      'and the Nix profiles converged to the cluster revision; --os lists pending OS updates (applied only as an ' +
      'approved plan, vibem node update --step)',
    args: [{ name: 'node' }],
    options: {
      all: { type: 'boolean', description: 'every connected ready node' },
      tools: { type: 'boolean', description: 'only the tools (default: tools and Nix)' },
      nix: { type: 'boolean', description: 'only the Nix packages (default: tools and Nix)' },
      os: { type: 'boolean', description: 'with --wait: also list the OS updates the node reports pending' },
      wait: { type: 'boolean', short: 'w', description: 'follow the jobs and print what they did' },
      timeout: { type: 'string', value: '<s>', description: 'with --wait: give up after this long (default 1800)' },
    },
    async run(ctx) {
      const node = ctx.arg('node') as string | undefined;
      if (!node === !ctx.flag('all')) throw new UsageError('give a node or --all', ctx.command);
      const timeout = ctx.int('timeout', { min: 10, max: 4 * 3600 });
      if (timeout !== undefined && !ctx.flag('wait')) throw new UsageError('--timeout needs --wait', ctx.command);
      if (ctx.flag('os') && !ctx.flag('wait')) throw new UsageError('--os needs --wait', ctx.command);
      const only = ctx.flag('tools') || ctx.flag('nix');
      const body = { tools: !only || ctx.flag('tools'), nix: !only || ctx.flag('nix') };
      const jobs = node
        ? [(await ctx.call('updateNodePackages', { params: { id: node }, body })).job]
        : (await ctx.call('updateAllNodePackages', { body })).jobs;
      if (!ctx.flag('wait')) {
        ctx.print(jobs, () =>
          jobs.map(
            (j) => `${j.id}  queued ${j.kind} on ${j.node_id ?? '?'} (vibem job show ${j.id}; --wait to follow)`,
          ),
        );
        return;
      }
      return followPackageJobs(
        ctx,
        jobs.map((j) => j.id),
        timeout ?? 1800,
        ctx.flag('os'),
      );
    },
  },
  {
    path: ['node', 'gc'],
    summary:
      'free disk on a node: dangling/old run images, inactive caches, archived workspaces (preview unless --apply)',
    args: [{ name: 'node', required: true }],
    options: {
      apply: { type: 'boolean', description: 'remove (default: only list what would be removed)' },
      'target-mb': {
        type: 'string',
        value: '<mb>',
        description: 'free down to this usage (default 80% of the budget)',
      },
    },
    async run(ctx) {
      const target = ctx.int('target-mb', { min: 0 });
      const res = await ctx.call('nodeDiskGc', {
        params: { id: ctx.arg('node') as string },
        body: { dry_run: !ctx.flag('apply'), ...(target !== undefined ? { target_mb: target } : {}) },
      });
      ctx.print(res, () => [
        ...res.items.map((i) =>
          line(i.step, i.label, `${i.freed_mb} MB`, i.error ? `error: ${oneLine(i.error, 120)}` : ''),
        ),
        `${res.node_name}: ${res.dry_run ? 'would go' : 'went'} from ${res.before_mb} to ${res.after_mb} MB ` +
          `(target ${res.target_mb} MB${res.over_target ? ', still over' : ''})` +
          (res.dry_run && res.items.length ? ' — run with --apply to remove' : ''),
      ]);
    },
  },
  {
    path: ['node', 'image', 'build'],
    summary:
      'build the node image natively on a node and push <registry>/<ns>/vibemachine:<version>-<arch> to the platform registry, as a job (task VM-278); --all-arches: the missing node and run images of every joined architecture, each on a node of that arch (task VM-553)',
    args: [{ name: 'node', required: false }],
    options: {
      'all-arches': {
        type: 'boolean',
        description:
          "instead of one node: queue the master's node image (and run image) for every architecture of a joined node that the registry lacks, on a connected node of that arch — what the master does after a deploy (registry.prebuild_node_images)",
      },
      manifest: {
        type: 'boolean',
        description: 'then push the multi-arch manifest <version> once every architecture is in the registry',
      },
      'no-push': { type: 'boolean', description: 'only build and tag the image on the node' },
      run: {
        type: 'boolean',
        description:
          "build the master's run image instead: <registry>/<ns>/vibemachine-run:<tag of its VIBEM_RUN_IMAGE>-<arch>, which nodes of that architecture then pull (task VM-298)",
      },
      wait: {
        type: 'boolean',
        short: 'w',
        description: 'follow the job, printing progress until it ends (exit 1 unless it succeeds)',
      },
      timeout: {
        type: 'string',
        value: '<s>',
        description: `give up waiting after s seconds (default ${IMAGE_BUILD_WAIT_S})`,
      },
    },
    async run(ctx) {
      const timeout = ctx.int('timeout', { min: 1 });
      if (ctx.flag('all-arches')) {
        if (ctx.arg('node') !== undefined) throw new UsageError('--all-arches takes no node', ctx.command);
        for (const f of ['manifest', 'no-push', 'run', 'wait'] as const) {
          if (ctx.flag(f)) throw new UsageError(`--all-arches does not take --${f}`, ctx.command);
        }
        if (timeout !== undefined) throw new UsageError('--all-arches does not take --timeout', ctx.command);
        const res = await ctx.call('prebuildNodeImages', {});
        ctx.print(res, () => prebuildLines(res));
        return;
      }
      if (ctx.arg('node') === undefined) throw new UsageError('a node (or --all-arches)', ctx.command);
      if (timeout !== undefined && !ctx.flag('wait')) throw new UsageError('--timeout needs --wait', ctx.command);
      if (ctx.flag('manifest') && ctx.flag('no-push')) {
        throw new UsageError('--manifest needs a push (drop --no-push)', ctx.command);
      }
      const accepted = await ctx.call('buildNodeImage', {
        params: { id: ctx.arg('node') as string },
        body: {
          push: !ctx.flag('no-push'),
          manifest: ctx.flag('manifest'),
          ...(ctx.flag('run') ? { target: 'run' as const } : {}),
        },
      });
      const id = accepted.job_id;
      if (!ctx.flag('wait')) {
        ctx.print(accepted, () => [
          `${id}  queued ${accepted.job.kind} (vibem job show ${id}; vibem job logs ${id}; --wait to follow)`,
        ]);
        return;
      }
      if (!ctx.json) ctx.out(`${id}  queued ${accepted.job.kind}`);
      const code = await follow(ctx, accepted.job, { timeoutS: IMAGE_BUILD_WAIT_S });
      if (code === 0 && !ctx.json) {
        const job = await ctx.call('getJob', { params: { id } });
        for (const l of imageBuildLines(job.result)) ctx.out(l);
      }
      return code;
    },
  },
  {
    path: ['node', 'image', 'ls'],
    summary:
      'the node image of every architecture in the platform registry for this version: current, missing, building or failed (task VM-279)',
    async run(ctx) {
      const res = await ctx.call('getNodeImages', {});
      ctx.print(res, () => nodeImageLines(res));
    },
  },
  {
    path: ['node', 'image', 'build-line'],
    summary:
      'a line to run on a Docker machine that is not a node (e.g. the first amd64 one): it builds the node image there and pushes it into the built-in registry, valid 2 h (task VM-292)',
    async run(ctx) {
      const res = await ctx.call('createNodeImageBootstrap', { body: {} });
      ctx.print(res, () => [
        `run as root on the machine (expires ${res.expires_at}):`,
        `  ${res.command}`,
        `it pushes ${res.image}:${res.version}-<its architecture>; the script checks the master CA ${res.ca_fingerprint}`,
      ]);
    },
  },
  {
    path: ['registry', 'test'],
    summary: 'test the container registry setting through a node: login, push and pull of a tiny image (task VM-206)',
    options: {
      project: {
        type: 'string',
        value: '<id|slug>',
        description: "the project's effective registry (default: the platform setting)",
      },
      node: { type: 'string', value: '<node>', description: 'node to test through (default: a connected one)' },
    },
    async run(ctx) {
      const project = ctx.str('project');
      const node = ctx.str('node');
      const res = await ctx.call('testRegistry', {
        body: { ...(project ? { project } : {}), ...(node ? { node } : {}) },
      });
      ctx.print(res, () => [
        ...res.steps.map((s) =>
          line(
            s.step,
            s.status,
            s.ms === null ? '' : `${(s.ms / 1000).toFixed(1)} s`,
            s.error ? oneLine(s.error, 160) : '',
          ),
        ),
        `${res.verdict.replace('_', ' ')}  ${res.kind} ${res.registry} as ${res.username} (${res.source} setting) ` +
          `through ${res.node_name} · ${res.image}`,
      ]);
    },
  },
  {
    path: ['registry', 'usage'],
    summary:
      'what the project images take in the container registry: images, versions, size and the versions beyond the cleanup policy, per project (task VM-317)',
    options: { refresh: { type: 'boolean', description: 'measure again instead of the 5-minute cache' } },
    async run(ctx) {
      const res = await ctx.call('getRegistryUsage', { query: ctx.flag('refresh') ? { refresh: true } : {} });
      ctx.print(res, () => registryUsageLines(res));
    },
  },
  {
    path: ['registry', 'cleanup'],
    summary:
      'delete project image versions beyond --keep per image (default 2: current + previous) as a job; fewer than 2 lists them and needs --yes (task VM-317)',
    options: {
      keep: { type: 'string', value: '<n>', description: 'versions to keep per image (default 2)' },
      'dry-run': { type: 'boolean', description: 'only list what would be deleted (in the job log)' },
      project: { type: 'string', value: '<id|slug>', description: "only this project's images" },
      yes: { type: 'boolean', description: 'confirm deleting beyond the policy (keep < 2)' },
      wait: { type: 'boolean', short: 'w', description: 'follow the job until it ends' },
    },
    async run(ctx) {
      const keep = ctx.int('keep', { min: 0 });
      const project = ctx.str('project');
      const accepted = await ctx.call('cleanupRegistry', {
        body: {
          ...(keep !== undefined ? { keep } : {}),
          ...(ctx.flag('dry-run') ? { dry_run: true } : {}),
          ...(project ? { project } : {}),
          ...(ctx.flag('yes') ? { confirm_prune: true } : {}),
        },
      });
      const id = accepted.job_id;
      if (!ctx.flag('wait')) {
        ctx.print(accepted, () => [`${id}  queued ${accepted.job.kind} (vibem job logs ${id}; --wait to follow)`]);
        return;
      }
      if (!ctx.json) ctx.out(`${id}  queued ${accepted.job.kind}`);
      return follow(ctx, accepted.job, { timeoutS: 3600 });
    },
  },
  {
    path: ['node', 'settings'],
    summary: "a node's settings: effective value, default and whether the owner set it, per group (task VM-134)",
    args: [{ name: 'node', required: true }],
    async run(ctx) {
      const n = await ctx.call('getNode', { params: { id: ctx.arg('node') as string } });
      ctx.print({ settings: n.settings ?? {}, effective_settings: n.effective_settings ?? {} }, () => settingsLines(n));
    },
  },
  {
    path: ['node', 'set'],
    summary:
      'change node settings: any knob with --set key=value (list below), name, resources, max runs, labels, taints',
    args: [{ name: 'node', required: true }],
    write: true,
    details: settingsHelp,
    options: {
      set: {
        type: 'string',
        multiple: true,
        value: '<key=value>',
        description: 'a node setting (repeatable; lists comma-separated; value "default" resets)',
      },
      name: { type: 'string', value: '<new>', description: 'rename (runs, logins and placement keep it)' },
      allocatable: {
        type: 'string',
        value: '<k=v,…>',
        description: 'cpus, memory_mb, disk_gb, pids (=default resets)',
      },
      reserve: { type: 'string', value: '<k=v,…>', description: 'kept for the host: cpus, memory_mb, disk_gb' },
      'per-run-max': { type: 'string', value: '<k=v,…>', description: 'ceiling per run: cpus, memory_mb, disk_gb' },
      'max-runs': { type: 'string', value: '<n>', description: 'runs at once on this node (capacity.max_runs)' },
      label: {
        type: 'string',
        multiple: true,
        value: '<k=v>',
        description: 'replace labels (repeatable; "none" clears)',
      },
      taint: {
        type: 'string',
        multiple: true,
        value: '<taint>',
        description: 'replace taints (repeatable; "none" clears)',
      },
    },
    async run(ctx) {
      const body: Record<string, unknown> = {};
      if (ctx.str('name')) body.name = ctx.str('name');
      const resources: Record<string, unknown> = {};
      const alloc = resourceOpt(ctx, 'allocatable');
      const reserve = resourceOpt(ctx, 'reserve');
      const perRun = resourceOpt(ctx, 'per-run-max');
      if (alloc) resources.allocatable = alloc;
      if (reserve) resources.reserve = reserve;
      if (perRun) resources.limits_per_run_max = perRun;
      if (Object.keys(resources).length) body.resources = resources;
      const maxRuns = ctx.int('max-runs', { min: 0, max: 1000 });
      if (maxRuns !== undefined) body.capacity = { max_runs: maxRuns };
      const labels = ctx.strs('label');
      if (labels.length) {
        body.labels = Object.fromEntries(
          labels
            .filter((l) => l !== 'none')
            .map((l) => {
              const i = l.indexOf('=');
              if (i < 1) throw new UsageError('--label must be key=value', ctx.command);
              return [l.slice(0, i), l.slice(i + 1)];
            }),
        );
      }
      const taints = ctx.strs('taint');
      if (taints.length) body.taints = taints.filter((t) => t !== 'none');
      const sets = ctx.strs('set');
      if (sets.length) {
        const settings: Record<string, unknown> = {};
        for (const kv of sets) {
          const i = kv.indexOf('=');
          if (i < 1)
            throw new UsageError('--set must be key=value (vibem node set --help lists the keys)', ctx.command);
          try {
            settings[kv.slice(0, i).trim()] = parseNodeSettingText(kv.slice(0, i).trim(), kv.slice(i + 1));
          } catch (err) {
            throw new UsageError((err as Error).message, ctx.command);
          }
        }
        body.settings = settings;
      }
      const projects = ctx
        .strs('projects')
        .flatMap((p) => p.split(','))
        .map((p) => p.trim())
        .filter(Boolean);
      if (projects.length === 1 && projects[0] === 'all') body.all_projects = true;
      else if (projects.length === 1 && projects[0] === 'none')
        Object.assign(body, { all_projects: false, allowed_projects: [] });
      else if (projects.length) Object.assign(body, { all_projects: false, allowed_projects: projects });
      if (Object.keys(body).length === 0) throw new UsageError('nothing to change', ctx.command);
      const n = await ctx.call('patchNode', { params: { id: ctx.arg('node') as string }, body: body as never });
      if (!body.name) ctx.renamedHint('node', ctx.arg('node') as string, n.name);
      const changed = Object.keys((body.settings as Record<string, unknown> | undefined) ?? {});
      ctx.print(n, () => [
        `${n.name}: max runs ${n.capacity.max_runs}; allocatable ${amounts(n.effective_resources.allocatable)}; per-run max ${amounts(n.effective_resources.limits_per_run_max)}`,
        ...changed.map((k) => {
          const meta = NODE_SETTINGS.find((m) => m.key === k);
          return `  ${k} = ${meta ? formatNodeSetting(meta, n.effective_settings?.[k]) : '?'}`;
        }),
        ...n.effective_resources.warnings.map((w) => `warning: ${w}`),
      ]);
    },
  },
  {
    path: ['node', 'mount', 'ls'],
    summary: "a node's automatic mounts: host path → path in runs, ro|rw, scope, required (task VM-135)",
    args: [{ name: 'node', required: true }],
    async run(ctx) {
      const n = await ctx.call('getNode', { params: { id: ctx.arg('node') as string } });
      ctx.print({ mounts: n.mounts ?? [], builtin: NODE_BUILTIN_MOUNTS }, () => mountLines(n));
    },
  },
  {
    path: ['node', 'mount', 'add'],
    summary:
      'mount a host path of the node into runs automatically (read-only unless --rw; a controller needs the owner to confirm rw)',
    args: [
      { name: 'node', required: true },
      { name: 'source', required: true },
    ],
    write: true,
    options: {
      target: { type: 'string', value: '<path>', description: 'path inside runs (default: the host path)' },
      rw: { type: 'boolean', description: 'read-write (default read-only)' },
      required: {
        type: 'boolean',
        description: 'runs of the scope fail when the source is missing (default: skipped)',
      },
      projects: { type: 'string', multiple: true, value: '<slug,…>', description: 'only runs of these projects' },
      modes: {
        type: 'string',
        multiple: true,
        value: '<mode,…>',
        description: 'only these modes: dev, test, merge, controller, chat, terminal',
      },
      description: { type: 'string', value: '<text>', description: 'what it is for' },
    },
    async run(ctx) {
      const target = ctx.str('target');
      const description = ctx.str('description');
      const n = await ctx.call('addNodeMount', {
        params: { id: ctx.arg('node') as string },
        body: {
          source: ctx.arg('source') as string,
          ...(target ? { target } : {}),
          mode: ctx.flag('rw') ? 'rw' : 'ro',
          required: ctx.flag('required'),
          scope: scopeOf(ctx),
          ...(description ? { description } : {}),
        },
      });
      ctx.print(n.mounts ?? [], () => mountLines(n));
    },
  },
  {
    path: ['node', 'mount', 'rm'],
    summary: 'remove an automatic mount of the node (by id m1, target or source path)',
    args: [
      { name: 'node', required: true },
      { name: 'mount', required: true },
    ],
    write: true,
    async run(ctx) {
      const n = await ctx.call('removeNodeMount', {
        params: { id: ctx.arg('node') as string, mount: ctx.arg('mount') as string },
      });
      ctx.print(n.mounts ?? [], () => mountLines(n));
    },
  },
  {
    path: ['node', 'env', 'ls'],
    summary: "a node's automatic env vars: name, value or vault secret, scope (task VM-135)",
    args: [{ name: 'node', required: true }],
    async run(ctx) {
      const n = await ctx.call('getNode', { params: { id: ctx.arg('node') as string } });
      ctx.print(n.env ?? [], () => envLines(n));
    },
  },
  {
    path: ['node', 'env', 'set'],
    summary: 'pass an env var into runs on the node: NAME=value, or NAME --secret <vault secret> (project-scoped)',
    args: [
      { name: 'node', required: true },
      { name: 'var', required: true },
    ],
    write: true,
    options: {
      secret: {
        type: 'string',
        value: '<name>',
        description:
          'a vault secret (delivered only to runs of projects it is scoped to) or <integration>:<mount>/<path>#<key> of a secrets integration; give NAME without =value',
      },
      projects: { type: 'string', multiple: true, value: '<slug,…>', description: 'only runs of these projects' },
      modes: { type: 'string', multiple: true, value: '<mode,…>', description: 'only these modes' },
    },
    async run(ctx) {
      const raw = ctx.arg('var') as string;
      const eq = raw.indexOf('=');
      const secret = ctx.str('secret');
      const name = eq >= 0 ? raw.slice(0, eq) : raw;
      if (eq >= 0 === (secret !== undefined)) {
        throw new UsageError('give NAME=value, or NAME with --secret <vault secret>', ctx.command);
      }
      const n = await ctx.call('setNodeEnv', {
        params: { id: ctx.arg('node') as string, name },
        body: { ...(secret !== undefined ? { secret } : { value: raw.slice(eq + 1) }), scope: scopeOf(ctx) },
      });
      ctx.print(n.env ?? [], () => envLines(n));
    },
  },
  {
    path: ['node', 'env', 'unset'],
    summary: 'stop passing an env var into runs on the node',
    args: [
      { name: 'node', required: true },
      { name: 'name', required: true },
    ],
    write: true,
    async run(ctx) {
      const n = await ctx.call('unsetNodeEnv', {
        params: { id: ctx.arg('node') as string, name: ctx.arg('name') as string },
      });
      ctx.print(n.env ?? [], () => envLines(n));
    },
  },
  {
    path: ['node', 'token', 'create'],
    summary: 'create a single-use join token (then on the node: vibem-node join --master URL --token T)',
    options: {
      name: { type: 'string', value: '<name>', description: 'token name' },
      ttl: { type: 'string', value: '<seconds>', description: 'lifetime (default 3600, 60–604800)' },
    },
    async run(ctx) {
      const ttl = ctx.int('ttl', { min: 60, max: 604_800 });
      const created = await ctx.call('createNodeJoinToken', {
        body: {
          ...(ctx.str('name') ? { name: ctx.str('name') } : {}),
          ...(ttl !== undefined ? { expires_in_s: ttl } : {}),
        },
      });
      // A global controller gets no token (task VM-437): it went to the owner's inbox.
      if ('sent_to' in created) {
        ctx.print(created, () => sentToInboxLines('join token', created));
        return;
      }
      // With the master's internal CA (task 260) the node joins over TLS and pins the CA by its fingerprint.
      // The master picks an address another machine reaches (task VM-408); older masters: the CLI's own.
      const master =
        created.master_url ??
        (created.ca_fingerprint ? ctx.settings.api.replace(/^http:/i, 'https:') : ctx.settings.api);
      ctx.print(created, () => [
        line(created.token.id, `expires ${created.token.expires_at ?? 'never'}`),
        created.secret,
        `on the node: vibem-node join --master ${master} --token <the token above>` +
          (created.ca_fingerprint ? ` --ca-sha256 ${created.ca_fingerprint}` : ''),
        // A Docker node of the master's published release with one line (VM-1333, docs/INSTALL-NODE.md).
        ...(created.release_tag
          ? [
              `or with Docker, one line: ${nodeInstallCommand({
                release_tag: created.release_tag,
                master,
                token: '<the token above>',
                ca_fingerprint: created.ca_fingerprint,
              })}`,
            ]
          : []),
        // A Docker node from a checkout of the repo (task 90, docs/INSTALL-NODE.md).
        `or with Docker from a checkout: VIBEM_MASTER_URL=${master} VIBEM_JOIN_TOKEN=<the token above>` +
          (created.ca_fingerprint ? ` VIBEM_JOIN_CA_SHA256=${created.ca_fingerprint}` : '') +
          ' docker compose -p vibem-node --profile node up -d --build',
        ...(created.master_url_warning ? [`note: ${created.master_url_warning}`] : []),
      ]);
    },
  },
  {
    path: ['node', 'token', 'ls'],
    summary: 'list the join tokens not used yet (single use; expired ones fail to join), task VM-181',
    list: true,
    async run(ctx) {
      await ctx.list(
        // Only join tokens, whatever else --filter narrows.
        (query) => {
          const filter = { ...(query.filter as Record<string, unknown> | undefined), scope: { eq: 'join' } };
          return ctx.call('listTokens', { query: { ...query, filter } as never });
        },
        (t: ApiToken) => line(t.id, t.name, `created ${t.created_at}`, `expires ${t.expires_at ?? 'never'}`),
      );
    },
  },
  {
    path: ['node', 'token', 'rm'],
    summary: 'revoke a join token not used yet (only join tokens; see `vibem node token ls`)',
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const id = ctx.arg('id') as string;
      const page = await ctx.call('listTokens', { query: { filter: { scope: { eq: 'join' } }, limit: 500 } as never });
      if (!page.items.some((t) => t.id === id)) {
        throw new UsageError(`${id} is not an unused join token (vibem node token ls)`, ctx.command);
      }
      const res = await ctx.call('deleteToken', { params: { id } });
      ctx.print(res, () => [`join token ${id} revoked`]);
    },
  },
  {
    path: ['node', 'rm'],
    summary:
      'remove a joined node (its token is revoked, its record deleted; the machine keeps its data unless --wipe); without --confirm-name only says what happens',
    args: [{ name: 'node', required: true }],
    options: {
      'confirm-name': { type: 'string', value: '<name>', description: 'type the node name to remove it' },
      wipe: {
        type: 'boolean',
        description:
          'also wipe the machine (task VM-275): the node stops its runs, deletes its data dir and removes its own container',
      },
    },
    write: true,
    async run(ctx) {
      const ref = ctx.arg('node') as string;
      const node = await ctx.call('getNode', { params: { id: ref } });
      const typed = ctx.str('confirm-name');
      const wipe = ctx.flag('wipe');
      if (typed !== node.name) {
        if (typed !== undefined) throw new UsageError(`--confirm-name must be ${node.name}`, ctx.command);
        ctx.print({ id: node.id, name: node.name, removed: false, wipe }, () => [
          `would remove node ${node.name} (${node.id}): its token is revoked and its record deleted;`,
          'runs keep their history, its devices, mounts and settings go;',
          ...(wipe
            ? [
                'with --wipe the node (when online) kills its runs, deletes its data dir (workspaces, accounts, caches,',
                'tools), its config and its own container with its vibem- volumes; an offline or older node keeps its data.',
              ]
            : [
                'the machine keeps its data and the node process (stop it there, e.g. docker compose -p vibem-node down,',
                'or add --wipe); joining again creates a new node.',
              ]),
          `to remove it: vibem node rm ${ref} --confirm-name ${node.name}${wipe ? ' --wipe' : ''}`,
        ]);
        return;
      }
      const res = await ctx.call('deleteNode', { params: { id: node.id }, ...(wipe ? { query: { wipe: true } } : {}) });
      ctx.print(res, () => [
        res.wiped
          ? `node ${res.name} removed; the machine wipes ${res.wipe?.data_dir ?? 'its data'}${res.wipe?.container ? ` and container ${res.wipe.container}` : ''}`
          : `node ${res.name} removed (its data stays on the machine)`,
        ...res.notes.map((n) => `  note: ${n}`),
      ]);
    },
  },
  {
    path: ['node', 'provision'],
    summary: 'create a one-time bootstrap line for a new machine (autonomous add node, 1 h, single use)',
    options: {
      name: { type: 'string', value: '<name>', description: 'what to call the machine' },
      ttl: { type: 'string', value: '<seconds>', description: 'lifetime (default and at most 3600)' },
    },
    async run(ctx) {
      const ttl = ctx.int('ttl', { min: 60, max: 3600 });
      const created = await ctx.call('createProvisionToken', {
        body: {
          ...(ctx.str('name') ? { name: ctx.str('name') } : {}),
          ...(ttl !== undefined ? { expires_in_s: ttl } : {}),
        },
      });
      if ('sent_to' in created) {
        ctx.print(created, () => sentToInboxLines('bootstrap line', created));
        return;
      }
      // The script is fetched over plain HTTP; everything after it is pinned to the CA. The master picks an address
      // another machine can reach (task VM-201: this CLI often talks to it over loopback); older masters: ours.
      const url =
        created.bootstrap_url ??
        `${new URL(ctx.settings.api).origin.replace(/^https:/i, 'http:')}${created.bootstrap_path}`;
      ctx.print(created, () => [
        line(created.id, `"${created.name}" expires ${created.expires_at}`),
        `on the new machine (Linux with systemd, arm64/amd64): curl -fsSL ${url} | sudo sh`,
        ...(created.bootstrap_warning ? [`note: ${created.bootstrap_warning}`] : []),
        `it checks the master CA ${created.ca_fingerprint} and installs the provisioning probe`,
      ]);
    },
  },
];

/** `DEVICE_PROTECTS` of the shared schemas (the CLI loads only the light entry point). */
const DEVICE_PROTECTS = ['none', 'readonly', 'no-format'] as const;

/** Who may use a device (task 521): `all projects`, `no project yet`, or `projects: <n>`. */
function deviceProjects(d: { all_projects: boolean; allowed_projects: string[] }): string {
  if (d.all_projects) return 'all projects';
  return d.allowed_projects.length ? `projects: ${d.allowed_projects.length}` : 'no project yet';
}

/** Device commands (task 518, SPEC §4.8): what a node discovered and the owner's settings per device. */
export const deviceCommands: Command[] = [
  {
    path: ['device', 'ls'],
    summary: 'devices discovered on a node (USB, disks, serial, KVM, GPUs) with expose / exclusive / protect',
    args: [{ name: 'node', required: true }],
    async run(ctx) {
      const res = await ctx.call('getNodeDevices', { params: { id: ctx.arg('node') as string } });
      ctx.print(res, () =>
        res.items.length
          ? res.items.map((d) =>
              line(
                d.id,
                `${d.kind} ${d.label || d.name}${d.label ? ` (${d.name})` : ''} · ${d.connected ? (d.dev_path ?? 'connected') : 'unplugged'} · ${d.expose ? 'exposed' : 'not exposed'}${deviceShare(d)}${d.protect !== 'none' ? `, ${d.protect}` : ''} · ${deviceProjects(d)}${d.lock_run_id ? ` · locked by run ${d.lock_run_id}` : ''}${d.kind === 'gpu' && d.shared_run_ids?.length ? ` · used by ${d.shared_run_ids.length} run(s)` : ''}`,
              ),
            )
          : ['no devices discovered on this node'],
      );
    },
  },
  {
    path: ['device', 'set'],
    summary: 'name a device and choose whether runs may use it (owner; <device> = id, label, or kind when unique)',
    args: [
      { name: 'node', required: true },
      { name: 'device', required: true },
    ],
    write: true,
    options: {
      label: { type: 'string', value: '<label>', description: 'the name projects request it by' },
      expose: { type: 'boolean', description: 'runs may use it' },
      'no-expose': { type: 'boolean', description: 'runs may not use it' },
      exclusive: { type: 'boolean', description: 'one run at a time' },
      shared: { type: 'boolean', description: 'several runs at once' },
      'max-shared-runs': { type: 'string', value: '<n>', description: 'shared GPUs: most runs at once' },
      protect: { type: 'string', value: '<none|readonly|no-format>', description: 'write protection' },
      projects: {
        type: 'string',
        multiple: true,
        value: '<slug,…|all|none>',
        description: 'projects whose runs may use it (replaces the list; all = every project)',
      },
    },
    async run(ctx) {
      const body: DevicePatch = {};
      if (ctx.flag('expose') && ctx.flag('no-expose')) throw new UsageError('--expose or --no-expose', ctx.command);
      if (ctx.flag('exclusive') && ctx.flag('shared')) throw new UsageError('--exclusive or --shared', ctx.command);
      const label = ctx.str('label');
      if (label !== undefined) body.label = label;
      if (ctx.flag('expose')) body.expose = true;
      if (ctx.flag('no-expose')) body.expose = false;
      if (ctx.flag('exclusive')) body.exclusive = true;
      if (ctx.flag('shared')) body.exclusive = false;
      const maxShared = ctx.str('max-shared-runs');
      if (maxShared !== undefined) {
        const n = Number(maxShared);
        if (!Number.isInteger(n) || n < 1) throw new UsageError('--max-shared-runs: a whole number ≥ 1', ctx.command);
        body.max_shared_runs = n;
      }
      const protect = ctx.str('protect');
      if (protect !== undefined) {
        if (!(DEVICE_PROTECTS as readonly string[]).includes(protect)) {
          throw new UsageError(`--protect: one of ${DEVICE_PROTECTS.join(', ')}`, ctx.command);
        }
        body.protect = protect as DevicePatch['protect'];
      }
      Object.assign(body, deviceProjectsPatch(ctx.strs('projects'), ctx));
      if (Object.keys(body).length === 0) throw new UsageError('nothing to change', ctx.command);
      const d = await ctx.call('patchNodeDevice', {
        params: { id: ctx.arg('node') as string, dev: ctx.arg('device') as string },
        body,
      });
      ctx.print(d, () => [
        line(
          d.id,
          `${d.kind} ${d.label || d.name}: ${d.expose ? 'exposed' : 'not exposed'}${deviceShare(d)}, protect ${d.protect}, ${deviceProjects(d)}`,
        ),
      ]);
    },
  },
];

/** `, exclusive` / `, shared by up to 2 runs` (GPUs, task VM-271) / nothing. */
function deviceShare(d: Device): string {
  if (d.kind === 'gpu')
    return d.share === 'shared' ? `, shared by up to ${d.max_shared_runs ?? 1} runs` : ', exclusive';
  return d.exclusive ? ', exclusive' : '';
}

/** `--projects` / `--modes` (repeatable, comma-separated) as a mount/env scope. */
function scopeOf(ctx: Context): { projects?: string[]; modes?: never[] } {
  const list = (name: string) =>
    ctx
      .strs(name)
      .flatMap((v) => v.split(','))
      .map((v) => v.trim())
      .filter(Boolean);
  const projects = list('projects');
  const modes = list('modes');
  return { ...(projects.length ? { projects } : {}), ...(modes.length ? { modes: modes as never[] } : {}) };
}

/** `present`, `missing: <why>` or `presence unknown` as the node last reported the source (task VM-226). */
function presenceText(n: Node, source: string): string {
  const p = nodeMountPresence(n.last_heartbeat, source);
  return p.state === 'present' ? 'present' : p.state === 'missing' ? `missing: ${p.problem ?? ''}` : 'presence unknown';
}

/** `vibem node mount ls` lines: the node's own mounts (not editable), then the owner's. */
function mountLines(n: Node): string[] {
  return [
    ...NODE_BUILTIN_MOUNTS.map((m) => line('(node)', m.target, m.mode, `built in: ${m.description}`)),
    ...(n.mounts ?? []).map((m) =>
      line(
        m.id,
        `${m.source} → ${m.target}`,
        m.mode,
        nodeScopeLabel(m.scope),
        m.required ? 'required' : 'optional',
        presenceText(n, m.source),
        m.description ? oneLine(m.description, 60) : '',
      ),
    ),
    ...(n.mounts?.length ? [] : ['no automatic mounts (vibem node mount add <node> <host path>)']),
  ];
}

/** `vibem node env ls` lines (secret values are never shown, only the vault name). */
function envLines(n: Node): string[] {
  return (n.env ?? []).length
    ? (n.env ?? []).map((e) =>
        line(e.name, e.secret ? `secret:${e.secret}` : oneLine(e.value ?? '', 80), nodeScopeLabel(e.scope)),
      )
    : ['no automatic env vars (vibem node env set <node> NAME=value)'];
}

/** `cpus 2 of 3, memory 4096 of 6144 MB, disk 40 of 437 GB (2 active runs)` (task 277). */
function requestedLine(n: Node): string | undefined {
  const r = n.runs_resources;
  if (!r) return undefined;
  const a = n.effective_resources.allocatable;
  const of = (v: number, max: number | null, unit = '') =>
    `${Math.round(v * 100) / 100}${max !== null ? ` of ${max}` : ''}${unit}`;
  return (
    `cpus ${of(r.requested.cpus, a.cpus)}, memory ${of(r.requested.memory_mb, a.memory_mb, ' MB')}, ` +
    `disk ${of(r.requested.disk_gb, a.disk_gb, ' GB')} (${r.active_runs} active run${r.active_runs === 1 ? '' : 's'})`
  );
}

/**
 * How placement counts the node's run memory (VM-1311): `reserved 12288 MB, counted 2048 MB (used mode: peak 864 MB +
 * 30 %)`, `… (reserved mode)` or `… (reserved: <why used mode is off now>)`.
 */
export function memoryCountedLine(n: Pick<Node, 'runs_resources'>): string | undefined {
  const m = n.runs_resources?.memory;
  if (!m) return undefined;
  const mb = (v: number) => `${Math.round(v)} MB`;
  const how =
    m.mode === 'used'
      ? `used mode${m.used_mb !== null ? `: peak ${mb(m.used_mb)} + ${m.headroom_pct ?? 0} %` : ''}`
      : m.fallback
        ? `reserved: ${m.fallback}`
        : 'reserved mode';
  return `reserved ${mb(m.reserved_mb)}, counted ${mb(m.counted_mb)} (${how})`;
}

/** Per active run: `<id> running  req 1 CPU/2048 MB  limit 2 CPUs/3072 MB  now 35% CPU, 812 MB, disk 120 MB`. */
function runLines(n: Node): string[] | undefined {
  const runs = n.runs_resources?.runs;
  if (!runs?.length) return undefined;
  return runs.map((r) => {
    const req = r.requests ? `req ${r.requests.cpus} CPU/${r.requests.memory_mb} MB` : 'req n/a';
    const lim = r.limits ? `limit ${r.limits.cpus} CPU/${r.limits.memory_mb} MB` : 'limit n/a';
    const u = r.usage;
    const now = u
      ? `now ${u.cpu_pct !== null ? `${u.cpu_pct}% CPU` : 'CPU n/a'}, ${u.memory_mb !== null ? `${u.memory_mb} MB` : 'memory n/a'}${u.disk_mb !== null ? `, disk ${u.disk_mb} MB` : ''}`
      : 'not measured yet';
    return `${r.run_id} ${r.status}  ${req}  ${lim}  ${now}`;
  });
}

/** `1234 of 10240 MB (12%), host 35% free · not accepting runs (disk pressure)`. */
export function diskLine(n: Pick<Node, 'effective_resources'>): string | undefined {
  const d = n.effective_resources.disk;
  if (d.used_mb === null && d.host_free_pct === null) return undefined;
  const parts = [
    d.used_mb !== null
      ? `${d.used_mb} of ${d.budget_mb ?? '?'} MB${d.used_pct !== null ? ` (${d.used_pct}%)` : ''}`
      : 'not measured yet',
    ...(d.host_free_pct !== null ? [`host ${d.host_free_pct}% free`] : []),
  ];
  const why = [...(d.pressure ? ['disk pressure'] : []), ...(d.below_floor ? ['host disk below floor'] : [])];
  return parts.join(', ') + (why.length ? ` · not accepting runs (${why.join(', ')})` : '');
}
