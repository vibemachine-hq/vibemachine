/**
 * Tables and charts in chats (task VM-1003): the datasets a `table` or `chart` request may reference instead of raw
 * rows, resolved from the master's own data whenever the card is shown — account usage (`GET /usage` by account),
 * account limit windows (the accounts' provider limits), node history (`GET /nodes/:id/history`) and run stats
 * (`GET /runs/stats`). A project session's usage and run stats are limited to its project when it sends the request.
 */
import type {
  Account,
  ChatDataColumnResolved,
  ChatDataRow,
  ChatDataset,
  ChatDatasetResult,
  DataRange,
  NodeHistory,
  NodeHistoryMetric,
  NodeHistoryResolution,
  Project,
  RunGroupField,
  RunStats,
  RunStatsParams,
  UsageQuery,
  UsageReport,
} from '@vibem/shared';
import { shownProviderWindow } from '@vibem/shared';
import { HttpError } from '../errors.js';

export interface ChatDataDeps {
  usage?: { report(q: UsageQuery): UsageReport };
  runStats?: (query: RunStatsParams, restrictTo: string | null) => RunStats;
  nodeHistory?: { list(nodeId: string, q: { since?: string; by?: NodeHistoryResolution }): NodeHistory };
  /** A node by id or name (404 otherwise). */
  loadNode?: (ref: string) => { id: string; name: string };
  accounts: { list(): Account[] };
  projects: { resolve(ref: string): Project | undefined };
  now?: () => number;
}

const RANGE_MS: Record<DataRange, number> = {
  '1h': 3_600_000,
  '24h': 86_400_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
};

const NODE_METRIC_COLUMNS: Record<NodeHistoryMetric, { label: string; format: ChatDataColumnResolved['format'] }> = {
  cpu: { label: 'CPU', format: 'percent' },
  memory: { label: 'Memory', format: 'percent' },
  disk: { label: 'Disk', format: 'percent' },
  memory_mb: { label: 'Memory used', format: 'mb' },
  load1: { label: 'Load (1 min)', format: 'number' },
  temperature: { label: 'Temperature °C', format: 'number' },
};

const GROUP_LABELS: Partial<Record<RunGroupField, string>> = {
  project_id: 'Project',
  node_id: 'Node',
  account_id: 'Account',
  mode: 'Mode',
  status: 'Status',
  provider: 'Provider',
  model: 'Model',
};

export class ChatData {
  private readonly now: () => number;

  constructor(private readonly deps: ChatDataDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * Checks a dataset reference when the request is sent: a project session's usage and run stats are its project's
   * (another project is refused), the global controller's whatever it names; a node must exist.
   */
  checkDataset(dataset: ChatDataset, project: Project): ChatDataset {
    if (dataset.name === 'account_usage' || dataset.name === 'run_stats') {
      if (!project.internal) {
        if (dataset.project) {
          const named = this.deps.projects.resolve(dataset.project);
          if (named?.id !== project.id) {
            throw new HttpError(403, 'forbidden', "a project session can only show its own project's data");
          }
        }
        return { ...dataset, project: project.slug };
      }
      if (dataset.project && !this.deps.projects.resolve(dataset.project))
        throw HttpError.notFound('project not found');
      return dataset;
    }
    if (dataset.name === 'node_history') {
      const node = this.loader('node history', this.deps.loadNode)(dataset.node);
      return { ...dataset, node: node.id };
    }
    return dataset;
  }

  /** The dataset's rows now. */
  resolve(dataset: ChatDataset): ChatDatasetResult {
    switch (dataset.name) {
      case 'account_usage':
        return this.accountUsage(dataset);
      case 'account_limits':
        return this.accountLimits();
      case 'node_history':
        return this.nodeHistory(dataset);
      case 'run_stats':
        return this.runStats(dataset);
    }
  }

  private accountUsage(d: Extract<ChatDataset, { name: 'account_usage' }>): ChatDatasetResult {
    const usage = this.loader('account usage', this.deps.usage);
    const by = d.range === '24h' ? 'hour' : 'day';
    const step = by === 'hour' ? 3_600_000 : 86_400_000;
    const count = d.range === '24h' ? 24 : d.range === '7d' ? 7 : 30;
    // Whole buckets: 7 days = 7 bars (like the Usage page, VM-433).
    const since = new Date(Math.floor(this.now() / step) * step - (count - 1) * step).toISOString();
    const report = usage.report({ since, by, group: 'account', ...(d.project ? { project: d.project } : {}) });
    const accounts = new Map(this.deps.accounts.list().map((a) => [a.id, a]));
    const byAt = new Map<number, ChatDataRow>();
    for (let i = 0; i < count; i++) {
      const at = Date.parse(since) + i * step;
      byAt.set(at, { at: new Date(at).toISOString() });
    }
    const keys = new Map<string, number>();
    for (const p of report.series) {
      const at = Math.floor(Date.parse(p.bucket) / step) * step;
      const row = byAt.get(at);
      if (!row) continue;
      const key = `acc_${p.account_id ?? 'none'}`;
      const value = d.metric === 'cost' ? p.cost_usd : p.input + p.output + p.cache_read + p.cache_write;
      row[key] = ((row[key] as number | undefined) ?? 0) + value;
      keys.set(key, (keys.get(key) ?? 0) + value);
    }
    // Accounts in pool order (priority, then name), then deleted ones and usage without an account.
    const order = (key: string) => {
      const a = accounts.get(key.slice(4));
      return a ? [0, a.priority, a.name] : [key === 'acc_none' ? 2 : 1, 0, key];
    };
    const series = [...keys.entries()]
      .filter(([, total]) => total > 0)
      .map(([k]) => k)
      .sort((a, b) => {
        const [x, y] = [order(a), order(b)];
        return (
          (x[0] as number) - (y[0] as number) ||
          (x[1] as number) - (y[1] as number) ||
          String(x[2]).localeCompare(String(y[2]))
        );
      });
    const format = d.metric === 'cost' ? 'usd' : 'tokens';
    const rows = [...byAt.values()].map((r) => {
      for (const k of series) r[k] ??= 0;
      return r;
    });
    return {
      columns: [
        { key: 'at', label: by === 'hour' ? 'Hour' : 'Day', format: 'time' },
        ...series.map((key): ChatDataColumnResolved => {
          const a = accounts.get(key.slice(4));
          if (a) return { key, label: a.name, format, account_color: a.color };
          return { key, label: key === 'acc_none' ? 'no account' : 'deleted account', format };
        }),
      ],
      rows,
      x: 'at',
      series,
      type: 'stacked',
      note:
        `${d.metric === 'cost' ? 'Cost' : 'Tokens'} per ${by}, last ${d.range}` +
        (d.project ? ` · project ${d.project}` : '') +
        (series.length ? '' : ' · no usage in this range'),
    };
  }

  private accountLimits(): ChatDatasetResult {
    const rows: ChatDataRow[] = [];
    const now = this.now();
    const accounts = this.deps.accounts
      .list()
      .filter((a) => a.enabled)
      .sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
    for (const a of accounts) {
      for (const w of a.provider_limits?.windows ?? []) {
        // A window past its reported reset is unknown until the next report (VM-1984), not its old share.
        const shown = shownProviderWindow(w, now);
        rows.push({
          account: a.name,
          provider: a.provider,
          window: w.name,
          used_pct: shown?.utilization == null ? null : Math.round(shown.utilization * 1000) / 10,
          resets_at: shown?.resets_at ?? null,
          status: shown?.reset ? 'reset since report' : w.status,
        });
      }
    }
    return {
      columns: [
        { key: 'account', label: 'Account', format: 'text' },
        { key: 'provider', label: 'Provider', format: 'text' },
        { key: 'window', label: 'Window', format: 'text' },
        { key: 'used_pct', label: 'Used', format: 'percent' },
        { key: 'resets_at', label: 'Resets', format: 'time' },
        { key: 'status', label: 'Status', format: 'text' },
      ],
      rows,
      x: 'window',
      series: ['used_pct'],
      type: 'bar',
      note: rows.length ? 'As the providers last reported them' : 'No limit windows reported yet',
    };
  }

  private nodeHistory(d: Extract<ChatDataset, { name: 'node_history' }>): ChatDatasetResult {
    const history = this.loader('node history', this.deps.nodeHistory);
    const node = this.loader('node history', this.deps.loadNode)(d.node);
    const by: NodeHistoryResolution = d.range === '1h' || d.range === '24h' ? '1m' : '15m';
    const h = history.list(node.id, { since: new Date(this.now() - RANGE_MS[d.range]).toISOString(), by });
    const metrics = d.metrics ?? (['cpu', 'memory', 'disk'] as const);
    const pct = (used: number | null, total: number | null) =>
      used === null || !total ? null : Math.round((used / total) * 1000) / 10;
    const rows = h.samples.map((s) => {
      const row: ChatDataRow = { at: s.at };
      for (const m of metrics) {
        row[m] =
          m === 'cpu'
            ? s.cpu_pct === null
              ? null
              : Math.round(s.cpu_pct * 10) / 10
            : m === 'memory'
              ? pct(s.memory_used_mb, s.memory_total_mb)
              : m === 'disk'
                ? pct(s.disk_used_mb, s.disk_total_mb)
                : m === 'memory_mb'
                  ? s.memory_used_mb
                  : m === 'load1'
                    ? s.load1
                    : s.temperature_max;
      }
      return row;
    });
    return {
      columns: [
        { key: 'at', label: 'Time', format: 'time' },
        ...metrics.map((m) => ({ key: m, ...NODE_METRIC_COLUMNS[m] })),
      ],
      rows,
      x: 'at',
      series: [...metrics],
      type: 'line',
      note:
        `Node ${node.name}, last ${d.range}, averages per ${by === '1m' ? 'minute' : '15 minutes'}` +
        (rows.length ? '' : ' · no heartbeats in this range'),
    };
  }

  private runStats(d: Extract<ChatDataset, { name: 'run_stats' }>): ChatDatasetResult {
    const stats = this.loader('run stats', this.deps.runStats);
    const since = new Date(this.now() - RANGE_MS[d.range]).toISOString();
    const res = stats({ group_by: d.group_by, since, ...(d.project ? { project: d.project } : {}) }, null);
    const name = this.namer(d.group_by);
    const rows = res.groups.map((g) => {
      const raw = g.key[d.group_by] ?? null;
      const ended = g.succeeded + g.failed + g.other;
      return {
        group: raw === null ? '(none)' : name(raw),
        runs: g.runs,
        succeeded: g.succeeded,
        failed: g.failed,
        success_pct: ended ? Math.round((g.succeeded / ended) * 1000) / 10 : null,
        tokens: g.input + g.output + g.cache_read + g.cache_write,
        cost_usd: Math.round(g.cost_usd * 10_000) / 10_000,
        avg_duration_ms: g.timed ? Math.round(g.duration_ms / g.timed) : null,
      } satisfies ChatDataRow;
    });
    return {
      columns: [
        { key: 'group', label: GROUP_LABELS[d.group_by] ?? d.group_by, format: 'text' },
        { key: 'runs', label: 'Runs', format: 'number' },
        { key: 'succeeded', label: 'Succeeded', format: 'number' },
        { key: 'failed', label: 'Failed', format: 'number' },
        { key: 'success_pct', label: 'Success', format: 'percent' },
        { key: 'tokens', label: 'Tokens', format: 'tokens' },
        { key: 'cost_usd', label: 'Cost', format: 'usd' },
        { key: 'avg_duration_ms', label: 'Avg duration', format: 'duration_ms' },
      ],
      rows,
      x: 'group',
      series: ['cost_usd'],
      type: 'bar',
      note:
        `Runs of the last ${d.range} by ${(GROUP_LABELS[d.group_by] ?? d.group_by).toLowerCase()}` +
        (d.project ? ` · project ${d.project}` : '') +
        (rows.length ? '' : ' · no runs in this range'),
    };
  }

  /** Readable names of ids in a group column: account and node names, project slugs. */
  private namer(field: RunGroupField): (id: string) => string {
    if (field === 'account_id') {
      const names = new Map(this.deps.accounts.list().map((a) => [a.id, a.name]));
      return (id) => names.get(id) ?? id;
    }
    if (field === 'project_id') return (id) => this.deps.projects.resolve(id)?.slug ?? id;
    if (field === 'node_id' && this.deps.loadNode) {
      const load = this.deps.loadNode;
      return (id) => {
        try {
          return load(id).name;
        } catch {
          return id;
        }
      };
    }
    return (id) => id;
  }

  private loader<T>(what: string, dep: T | undefined): T {
    if (!dep) throw HttpError.conflict(`this master has no ${what}`, { reason: 'not_supported' });
    return dep;
  }
}
