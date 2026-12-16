#!/usr/bin/env node
// Performance budgets (decision 43, task 228): measures the CLI start, master API latency on a fixture of 5000 tasks,
// master RSS idle and under load, the node daemon's idle RSS and the image sizes, compares them with
// perf/baseline.json and WARNS (never fails) when a metric regressed by more than 20 %.
//
// The memory the master keeps idle (task VM-768) and after the load (VM-761) is read after a full GC: the master runs
// with `--inspect` on a second test port and the script asks V8 for `HeapProfiler.collectGarbage` over the inspector.
// The peak RSS during the load is reported for information only: without that GC it was bimodal (215 or 300-375 MB
// for the same build) because the requests' promoted garbage piles up in old space until V8 decides on a
// mark-compact, and when that happens depends on its heap growing heuristics, not on the code; the live heap stays
// ~57 MB either way.
//
// Timings on a busy node (VM-1639, VM-2112): the gate runs perf right after e2e, when the 1-minute load is often
// several times the CPUs and every start-up takes 2-4x longer. On such a node (load >= half the CPUs) the absolute
// millisecond metrics are shown but not judged (a `BUSY:` line instead of `WARN:`); the CLI is then judged by
// `cli_node_ratio`, its warm start over a bare `node -e 0` start measured interleaved with it, which load inflates
// alike (2.06 idle, 1.85-2.44 with every CPU taken vs 3-4x for the absolute time).
//
//   node scripts/perf-budget.mjs [--fast] [--json] [--cli-bin <file>] [--update-baseline]
//
// --fast (the gate's form): fewer CLI runs and a 10 s load instead of 60 s. The master and node run from their built
// `dist/` (`pnpm build`); without it those metrics are skipped. --update-baseline writes the measured values to
// perf/baseline.json — commit it with the reason in the message (e.g. "perf: new baseline, sqlite upgrade").
// Servers (and the master's inspector) bind 127.0.0.1 on free ports in 3101–3119 and run in a temp dir that is
// removed afterwards.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { availableParallelism, loadavg, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const BASELINE_FILE = join(root, 'perf', 'baseline.json');
/** A metric this much worse than its baseline is reported as a regression … */
export const REGRESSION = 0.2;
/** … when it is also worse by at least this much (sub-millisecond jitter on a 2 ms endpoint is not a regression). */
export const MIN_DELTA = { ms: 2, MB: 10 };
/** Units whose values a busy node inflates: not judged there (VM-2112). */
export const LOAD_SENSITIVE = new Set(['ms']);

/** Metric metadata: unit and whether smaller is better (all of ours are). */
export const METRICS = {
  cli_cold_ms: 'ms',
  cli_warm_median_ms: 'ms',
  cli_node_ratio: 'x',
  api_health_p95_ms: 'ms',
  api_tasks_list_p95_ms: 'ms',
  api_tasks_next_p95_ms: 'ms',
  master_rss_idle_gc_mb: 'MB',
  master_heap_idle_gc_mb: 'MB',
  master_rss_load_gc_mb: 'MB',
  master_heap_load_gc_mb: 'MB',
  master_rss_load_peak_mb: 'MB',
  node_rss_idle_mb: 'MB',
  image_vibemachine_mb: 'MB',
  image_vibemachine_run_mb: 'MB',
};

/** Metrics shown with their change but never flagged: too noisy to budget (VM-761). */
export const INFO_ONLY = new Set(['master_rss_load_peak_mb']);

/**
 * Compares measured values with the baseline: one row per metric with the change and whether it regressed
 * (> {@link REGRESSION} worse). Metrics missing on either side are reported without a verdict. With `busy` (the node
 * was busy, {@link busyNote}) a load-sensitive metric over budget is marked `unjudged` instead of `regressed`.
 */
export function compare(measured, baseline, { busy = false } = {}) {
  return Object.keys(METRICS).map((name) => {
    const value = measured[name] ?? null;
    const base = baseline?.metrics?.[name] ?? null;
    const change = value !== null && base !== null && base > 0 ? (value - base) / base : null;
    const over =
      !INFO_ONLY.has(name) && change !== null && change > REGRESSION && value - base >= (MIN_DELTA[METRICS[name]] ?? 0);
    const unjudged = over && busy && LOAD_SENSITIVE.has(METRICS[name]);
    return {
      name,
      unit: METRICS[name],
      value,
      baseline: base,
      change,
      info: INFO_ONLY.has(name),
      regressed: over && !unjudged,
      unjudged,
    };
  });
}

/** A node whose 1-minute load average is at least this share of its CPUs is too busy for trustworthy timings … */
export const BUSY_LOAD = 0.5;

/**
 * … and the report says so (VM-1639: the gate measured the CLI right after e2e, its start-up looked 2x slower and
 * re-measured on an idle node matched the baseline). Returns the note, or null on a quiet node.
 */
export function busyNote(load1, cpus) {
  if (!(cpus > 0) || load1 < cpus * BUSY_LOAD) return null;
  return `node busy at the start (load ${load1.toFixed(1)} on ${cpus} CPUs): timings may be inflated; re-measure on an idle node before blaming the code or updating the baseline`;
}

/**
 * The report lines (`name value (baseline, change)`, a WARN line per regression and a BUSY line per timing over budget
 * on a busy node, which the gate does not count as a regression).
 */
export function report(rows) {
  const fmt = (v, unit) =>
    v === null
      ? 'n/a'
      : unit === 'x'
        ? `${(Math.round(v * 100) / 100).toFixed(2)} x`
        : `${Math.round(v * 10) / 10} ${unit}`;
  const lines = rows.map((r) => {
    const delta = r.change === null ? '' : ` (${r.change >= 0 ? '+' : ''}${Math.round(r.change * 100)} %)`;
    const info = r.info ? '   (info, not budgeted)' : '';
    return `${r.name.padEnd(26)} ${fmt(r.value, r.unit).padStart(10)}   baseline ${fmt(r.baseline, r.unit)}${delta}${info}`;
  });
  for (const r of rows.filter((x) => x.regressed)) {
    lines.push(`WARN: ${r.name} regressed ${Math.round(r.change * 100)} % (> ${REGRESSION * 100} %) vs the baseline`);
  }
  for (const r of rows.filter((x) => x.unjudged)) {
    lines.push(
      `BUSY: ${r.name} +${Math.round(r.change * 100)} % on a busy node, not judged (timings inflated by load)`,
    );
  }
  return lines;
}

const p95 = (xs) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * 0.95))];
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rssMb = (pid) => {
  try {
    const kb = /VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1];
    return kb ? Number(kb) / 1024 : null;
  } catch {
    return null;
  }
};

/**
 * CLI start: the first run with an empty compile cache, then the median of warm runs (`vibem --version`), and the warm
 * median over the median of bare `node -e 0` starts interleaved with them (`cli_node_ratio`, robust to load, VM-2112).
 */
export function measureCli(bin, runs) {
  const cache = mkdtempSync(join(tmpdir(), 'vibem-perf-cli-'));
  try {
    const env = { ...process.env, XDG_CACHE_HOME: cache };
    const once = () => {
      const t = process.hrtime.bigint();
      const r = spawnSync(process.execPath, [bin, '--version'], { env, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`vibem --version exited ${r.status}: ${r.stderr.trim()}`);
      return Number(process.hrtime.bigint() - t) / 1e6;
    };
    const bare = () => {
      const t = process.hrtime.bigint();
      spawnSync(process.execPath, ['-e', '0'], { env });
      return Number(process.hrtime.bigint() - t) / 1e6;
    };
    const cold = once();
    const warm = [];
    const node = [];
    for (let i = 0; i < runs; i++) {
      warm.push(once());
      node.push(bare());
    }
    const warmMedian = median(warm);
    return { cli_cold_ms: cold, cli_warm_median_ms: warmMedian, cli_node_ratio: warmMedian / median(node) };
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
}

/**
 * A full GC of a Node process started with `--inspect=127.0.0.1:<port>` (V8 `CollectAllAvailableGarbage` through the
 * inspector's `HeapProfiler.collectGarbage`), then its memory: `rss_mb` from /proc (the pooled pages the GC freed
 * are given back) and `heap_mb` = `heapUsed`, the live heap. Throws when the inspector is not reachable.
 */
export async function memoryAfterGc(inspectPort, pid, timeoutMs = 15_000) {
  const targets = await (await fetch(`http://127.0.0.1:${inspectPort}/json/list`)).json();
  const url = targets[0]?.webSocketDebuggerUrl;
  if (!url) throw new Error(`no inspector target on port ${inspectPort}`);
  const ws = new WebSocket(url);
  const pending = new Map();
  let nextId = 0;
  const failAll = (err) => {
    for (const { reject } of pending.values()) reject(err);
    pending.clear();
  };
  ws.onmessage = (m) => {
    const msg = JSON.parse(String(m.data));
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    pending.delete(msg.id);
    if (msg.error) waiter.reject(new Error(`inspector: ${msg.error.message}`));
    else waiter.resolve(msg.result);
  };
  ws.onclose = () => failAll(new Error('inspector connection closed'));
  const timer = setTimeout(() => {
    failAll(new Error('inspector did not answer in time'));
    ws.close();
  }, timeoutMs);
  try {
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error(`cannot connect to the inspector on port ${inspectPort}`));
    });
    const call = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    await call('HeapProfiler.collectGarbage');
    const res = await call('Runtime.evaluate', { expression: 'process.memoryUsage().heapUsed', returnByValue: true });
    const heapUsed = res?.result?.value;
    if (typeof heapUsed !== 'number') throw new Error('inspector: no heapUsed');
    return { rss_mb: rssMb(pid), heap_mb: heapUsed / 1024 / 1024 };
  } finally {
    clearTimeout(timer);
    ws.onclose = null;
    ws.close();
  }
}

async function freePort(skip = []) {
  for (let port = 3101; port <= 3119; port++) {
    if (skip.includes(port)) continue;
    const ok = await new Promise((resolve) => {
      const s = createServer();
      s.once('error', () => resolve(false));
      s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (ok) return port;
  }
  throw new Error('no free port in 3101–3119');
}

/** Master on a 5000-task fixture: API p95 (health, tasks list, tasks next), RSS idle and under load; node RSS idle. */
async function measureServers({ loadMs, tasks }) {
  const masterMain = join(root, 'packages', 'master', 'dist', 'main.js');
  const nodeBin = join(root, 'packages', 'node', 'dist', 'bin.js');
  if (!existsSync(masterMain)) return { skipped: 'packages/master/dist missing (pnpm build)' };
  const dir = mkdtempSync(join(tmpdir(), 'vibem-perf-'));
  const children = [];
  const out = {};
  try {
    const port = await freePort();
    const env = {
      ...process.env,
      VIBEM_ROLE: 'master',
      VIBEM_DATA_DIR: join(dir, 'master'),
      VIBEM_HOST: '127.0.0.1',
      VIBEM_PORT: String(port),
      VIBEM_LOG_LEVEL: 'warn',
    };
    const inspectPort = await freePort([port]);
    const master = spawn(process.execPath, [`--inspect=127.0.0.1:${inspectPort}`, masterMain], {
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    children.push(master);
    let stderr = '';
    master.stderr.on('data', (c) => (stderr += c));
    const base = `http://127.0.0.1:${port}/api/v1`;
    let token = '';
    const api = async (method, path, body, bearer = token) => {
      const res = await fetch(base + path, {
        method,
        headers: { authorization: `Bearer ${bearer}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${await res.text()}`);
      return res.json();
    };
    for (let i = 0; ; i++) {
      if (master.exitCode !== null) throw new Error(`master exited: ${stderr.slice(-500)}`);
      if (
        await fetch(`${base}/health`).then(
          (r) => r.ok,
          () => false,
        )
      )
        break;
      if (i > 300) throw new Error('master did not become healthy in 30 s');
      await sleep(100);
    }
    // An owner token through the local admin command (works beside the running master).
    const minted = spawnSync(process.execPath, [masterMain, 'token', 'create', '--name', 'perf'], {
      env,
      encoding: 'utf8',
    });
    token = /vbm_[A-Za-z0-9_-]+/.exec(minted.stdout)?.[0] ?? '';
    if (!token) throw new Error(`token create failed: ${minted.stderr || minted.stdout}`);
    // The owner rate limit (6000/min) would throttle the fixture and the load: lift it for this throwaway master.
    const unlimited = { per_minute: 10_000_000, burst: 1_000_000 };
    await api('PATCH', '/config', { guards: { rate: { owner: unlimited, controller: unlimited } } });
    const project = await api('POST', '/projects', { name: 'Perf' });
    const slug = project.slug;
    // The fixture: `tasks` tasks, created 8 at a time.
    let next = 0;
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        while (next < tasks) {
          const n = next++;
          await api('POST', `/projects/${slug}/tasks`, {
            title: `Perf task ${n}`,
            priority: n % 3,
            allow_duplicate: true,
          });
        }
      }),
    );
    // `tasks/next` is for agents: a controller token of the project (owner tokens are refused there).
    const controller = (await api('POST', '/tokens', { scope: `controller:${slug}`, name: 'perf' })).secret;
    // Idle after the fixture: read after a full GC (VM-768), else the fixture's uncollected garbage swings it.
    await sleep(2000);
    const idle = await memoryAfterGc(inspectPort, master.pid);
    out.master_rss_idle_gc_mb = idle.rss_mb;
    out.master_heap_idle_gc_mb = idle.heap_mb;
    const timed = async (path, n, bearer = token) => {
      const xs = [];
      for (let i = 0; i < n; i++) {
        const t = performance.now();
        await api('GET', path, undefined, bearer);
        xs.push(performance.now() - t);
      }
      return p95(xs);
    };
    out.api_health_p95_ms = await timed('/health', 200);
    out.api_tasks_list_p95_ms = await timed(`/projects/${slug}/tasks?limit=50`, 100);
    out.api_tasks_next_p95_ms = await timed(`/projects/${slug}/tasks/next`, 100, controller);
    // Load: 4 concurrent clients mixing list/next/health for `loadMs`; then the memory kept after a full GC is the
    // metric, the peak RSS during the load only information (VM-761).
    let peak = 0;
    const end = Date.now() + loadMs;
    const sampler = setInterval(() => (peak = Math.max(peak, rssMb(master.pid) ?? 0)), 250);
    const calls = [
      () => api('GET', `/projects/${slug}/tasks?limit=50`),
      () => api('GET', `/projects/${slug}/tasks/next`, undefined, controller),
      () => api('GET', '/health'),
    ];
    await Promise.all(
      Array.from({ length: 4 }, async (_, w) => {
        for (let i = w; Date.now() < end; i++) await calls[i % calls.length]();
      }),
    );
    clearInterval(sampler);
    out.master_rss_load_peak_mb = peak || null;
    const kept = await memoryAfterGc(inspectPort, master.pid);
    out.master_rss_load_gc_mb = kept.rss_mb;
    out.master_heap_load_gc_mb = kept.heap_mb;
    // Node daemon idle: join, run, wait for its first heartbeats.
    if (existsSync(nodeBin)) {
      const join_ = await api('POST', '/nodes/tokens', { name: 'perf' });
      const nodeEnv = {
        ...process.env,
        HOME: join(dir, 'home'),
        VIBEM_NODE_CONFIG: join(dir, 'node.json'),
        VIBEM_NODE_DATA: join(dir, 'node-data'),
        VIBEM_NODE_SPOOL_DIR: join(dir, 'spool'),
        VIBEM_NODE_REAP_ORPHANS: '0',
      };
      const joined = spawnSync(
        process.execPath,
        [nodeBin, 'join', '--master', `http://127.0.0.1:${port}`, '--token', join_.secret, '--name', 'perf'],
        { env: nodeEnv, encoding: 'utf8' },
      );
      if (joined.status !== 0) throw new Error(`node join failed: ${joined.stderr}`);
      const node = spawn(process.execPath, [nodeBin, 'run'], { env: nodeEnv, stdio: 'ignore' });
      children.push(node);
      await sleep(8000);
      out.node_rss_idle_mb = rssMb(node.pid);
    }
    return out;
  } finally {
    for (const c of children) if (c.exitCode === null) c.kill('SIGTERM');
    await sleep(500);
    for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Sizes of the local images (decision 35: report, warn on > 20 % growth). */
function measureImages() {
  const size = (image) => {
    const r = spawnSync('docker', ['image', 'inspect', image, '--format', '{{.Size}}'], { encoding: 'utf8' });
    return r.status === 0 ? Number(r.stdout.trim()) / 1024 / 1024 : null;
  };
  return { image_vibemachine_mb: size('vibemachine:dev'), image_vibemachine_run_mb: size('vibemachine-run:dev') };
}

async function main() {
  const { values } = parseArgs({
    options: {
      fast: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      'cli-bin': { type: 'string' },
      'update-baseline': { type: 'boolean', default: false },
      tasks: { type: 'string', default: '5000' },
    },
  });
  const notes = [];
  const busy = busyNote(loadavg()[0], availableParallelism());
  if (busy) notes.push(busy);
  let bin = values['cli-bin'];
  let bundleDir;
  if (!bin) {
    // A fresh bundle of the current sources (esbuild, ~1 s), so --fast does not need `pnpm build`.
    bundleDir = mkdtempSync(join(tmpdir(), 'vibem-perf-bundle-'));
    const { bundleCli } = await import(join(root, 'packages', 'cli', 'build.mjs'));
    await bundleCli(bundleDir);
    bin = join(bundleDir, 'vibem.mjs');
  }
  const measured = {};
  try {
    Object.assign(measured, measureCli(bin, values.fast ? 10 : 30));
  } finally {
    if (bundleDir) rmSync(bundleDir, { recursive: true, force: true });
  }
  const servers = await measureServers({ loadMs: values.fast ? 10_000 : 60_000, tasks: Number(values.tasks) });
  if (servers.skipped) notes.push(`master/node metrics skipped: ${servers.skipped}`);
  else Object.assign(measured, servers);
  Object.assign(measured, measureImages());

  const baseline = existsSync(BASELINE_FILE) ? JSON.parse(readFileSync(BASELINE_FILE, 'utf8')) : null;
  const rows = compare(measured, baseline, { busy: busy !== null });
  if (values.json) console.log(JSON.stringify({ measured, rows, notes }, null, 2));
  else {
    for (const line of report(rows)) console.log(line);
    for (const n of notes) console.log(`note: ${n}`);
    if (!baseline) console.log(`note: no baseline (${BASELINE_FILE}); create it with --update-baseline`);
  }
  if (values['update-baseline']) {
    const metrics = Object.fromEntries(
      Object.entries(measured)
        .filter(([, v]) => typeof v === 'number')
        .map(([k, v]) => [k, METRICS[k] === 'x' ? Math.round(v * 100) / 100 : Math.round(v * 10) / 10]),
    );
    writeFileSync(
      BASELINE_FILE,
      `${JSON.stringify({ measured_at: new Date().toISOString(), host: process.arch, fast: values.fast, metrics }, null, 2)}\n`,
    );
    console.log(`baseline written to ${BASELINE_FILE} — commit it with the reason`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    // A broken measurement is reported, but the budget never fails the gate (decision 43).
    console.error(`perf-budget: ${err instanceof Error ? err.message : String(err)}`);
  });
}
