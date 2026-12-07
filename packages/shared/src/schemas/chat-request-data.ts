// Tables and charts in chats (task VM-1003): chat request kinds a controller or chat session uses to show data inline.
// It sends rows (with optional columns) or a reference to a dataset the master knows — account usage, account limit
// windows, node history, run stats — and, for a chart, a type (line, bar, stacked bars). The chat renders a sortable
// table or a chart with tooltips. Nobody answers them: they are shown, not asked; the master stores them answered at once.
import { z } from 'zod';
import { BodyText, NonEmptyString, Timestamp, TitleText } from './common.js';
import { named } from './registry.js';
import { RUN_GROUP_FIELDS } from './run.js';

/** How a column's values are shown (and sorted: numbers by value, text by locale). */
export const DATA_FORMATS = ['text', 'number', 'percent', 'usd', 'tokens', 'mb', 'duration_ms', 'time'] as const;
export type DataFormat = (typeof DATA_FORMATS)[number];
export const CHART_TYPES = ['line', 'bar', 'stacked'] as const;
export type ChartType = (typeof CHART_TYPES)[number];
export const DATA_ROWS_MAX = 500;
export const DATA_COLUMNS_MAX = 20;
/** Series a chart draws at most. */
export const CHART_SERIES_MAX = 12;

const ColumnKey = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_.:-]+$/, 'letters, digits, _ . : -');

export const ChatDataColumn = named(
  'ChatDataColumn',
  z.strictObject({
    key: ColumnKey,
    /** Header text; default the key. */
    label: z.string().trim().min(1).max(80).optional(),
    /** Default: `number` when every value is a number, else `text`. */
    format: z.enum(DATA_FORMATS).optional(),
  }),
);
export type ChatDataColumn = z.infer<typeof ChatDataColumn>;

export const ChatDataValue = z.union([z.string().max(500), z.number().finite(), z.boolean(), z.null()]);
export type ChatDataValue = z.infer<typeof ChatDataValue>;
export const ChatDataRow = z.record(ColumnKey, ChatDataValue);
export type ChatDataRow = z.infer<typeof ChatDataRow>;

export const DATA_RANGES = ['1h', '24h', '7d', '30d'] as const;
export type DataRange = (typeof DATA_RANGES)[number];
export const NODE_HISTORY_METRICS = ['cpu', 'memory', 'disk', 'memory_mb', 'load1', 'temperature'] as const;
export type NodeHistoryMetric = (typeof NODE_HISTORY_METRICS)[number];

/**
 * Datasets the master resolves when the card is shown (always current, no raw rows in the request):
 * - `account_usage`: cost or tokens per hour (24h) or day, one series per account;
 * - `account_limits`: the provider limit windows (5-hour, weekly, …) of every enabled account, used %;
 * - `node_history`: a node's CPU, memory and disk use over time (the node page's history);
 * - `run_stats`: runs grouped by a field (mode, model, node, …) with outcomes, tokens and cost.
 * A project session's `account_usage` and `run_stats` cover its own project; the global controller's any or all.
 */
export const ChatDataset = named(
  'ChatDataset',
  z.discriminatedUnion('name', [
    z.strictObject({
      name: z.literal('account_usage'),
      range: z.enum(['24h', '7d', '30d']).default('7d'),
      metric: z.enum(['cost', 'tokens']).default('cost'),
      /** Project id or slug (set by the master for a project session). */
      project: NonEmptyString.max(128).optional(),
    }),
    z.strictObject({ name: z.literal('account_limits') }),
    z.strictObject({
      name: z.literal('node_history'),
      /** Node id or name. */
      node: NonEmptyString.max(128),
      range: z.enum(DATA_RANGES).default('24h'),
      metrics: z.array(z.enum(NODE_HISTORY_METRICS)).min(1).max(6).optional(),
    }),
    z.strictObject({
      name: z.literal('run_stats'),
      group_by: z.enum(RUN_GROUP_FIELDS).default('mode'),
      range: z.enum(DATA_RANGES).default('7d'),
      project: NonEmptyString.max(128).optional(),
    }),
  ]),
);
export type ChatDataset = z.infer<typeof ChatDataset>;
export type ChatDatasetInput = z.input<typeof ChatDataset>;
export const CHAT_DATASET_NAMES = ['account_usage', 'account_limits', 'node_history', 'run_stats'] as const;

const sourceFields = {
  title: TitleText,
  /** What it shows (markdown). */
  text: BodyText.optional(),
  /** Inline rows; or `dataset`. */
  rows: z.array(ChatDataRow).min(1).max(DATA_ROWS_MAX).optional(),
  /** Columns in order with labels and formats; default every key of the rows. */
  columns: z.array(ChatDataColumn).min(1).max(DATA_COLUMNS_MAX).optional(),
  dataset: ChatDataset.optional(),
};

const oneSource = (s: { rows?: unknown; dataset?: unknown }) => (s.rows === undefined) !== (s.dataset === undefined);
const ONE_SOURCE = { message: 'give either rows or dataset' };

/** The spec of a `table` request (VM-1003). */
export const ChatRequestTableSpec = named(
  'ChatRequestTableSpec',
  z
    .strictObject({
      ...sourceFields,
      /** Initial sort; the owner can sort by any column. */
      sort: z.strictObject({ key: ColumnKey, dir: z.enum(['asc', 'desc']).default('desc') }).optional(),
    })
    .refine(oneSource, ONE_SOURCE),
);
export type ChatRequestTableSpec = z.infer<typeof ChatRequestTableSpec>;
export type ChatRequestTableSpecInput = z.input<typeof ChatRequestTableSpec>;

/** The spec of a `chart` request (VM-1003). */
export const ChatRequestChartSpec = named(
  'ChatRequestChartSpec',
  z
    .strictObject({
      ...sourceFields,
      /** Default: `line` for a time axis, else `bar`; a dataset brings its own. */
      type: z.enum(CHART_TYPES).optional(),
      /** The x axis column; default the first column. */
      x: ColumnKey.optional(),
      /** The value columns drawn; default every number column but x. */
      series: z.array(ColumnKey).min(1).max(CHART_SERIES_MAX).optional(),
    })
    .refine(oneSource, ONE_SOURCE),
);
export type ChatRequestChartSpec = z.infer<typeof ChatRequestChartSpec>;
export type ChatRequestChartSpecInput = z.input<typeof ChatRequestChartSpec>;

/** Nobody answers a table or chart; the master stores this at once. */
export const ChatRequestShownAnswer = named('ChatRequestShownAnswer', z.strictObject({ shown: z.literal(true) }));
export type ChatRequestShownAnswer = z.infer<typeof ChatRequestShownAnswer>;

/** `GET /chat-requests/:id/data` and inline rows alike: what a table or chart shows. */
export const ChatData = named(
  'ChatData',
  z.object({
    columns: z.array(
      z.object({
        key: z.string(),
        label: z.string(),
        format: z.enum(DATA_FORMATS),
        /** A series that is an account: its colour (index of the account palette, VM-348). */
        account_color: z.int().min(0).optional(),
      }),
    ),
    rows: z.array(z.record(z.string(), ChatDataValue)),
    /** The x axis column of a chart. */
    x: z.string().nullable(),
    /** The value columns a chart draws. */
    series: z.array(z.string()),
    /** The chart type (the spec's, else the dataset's or the default). */
    type: z.enum(CHART_TYPES),
    /** When a dataset was read (null: inline rows). */
    generated_at: Timestamp.nullable(),
    /** A one-line note, e.g. a range or why it is empty. */
    note: z.string().nullable(),
  }),
);
export type ChatData = z.infer<typeof ChatData>;
export type ChatDataColumnResolved = ChatData['columns'][number];

/** A dataset as resolved by the master, before the spec's chart options apply. */
export interface ChatDatasetResult {
  columns: ChatDataColumnResolved[];
  rows: ChatDataRow[];
  x: string | null;
  series: string[];
  type: ChartType;
  note: string | null;
}

export const DATASET_LABELS: Record<ChatDataset['name'], string> = {
  account_usage: 'Account usage',
  account_limits: 'Account limit windows',
  node_history: 'Node history',
  run_stats: 'Run stats',
};

/** Columns of inline rows: the spec's, else every key in first-seen order, formats guessed. */
export function inlineColumns(
  rows: readonly ChatDataRow[],
  columns?: readonly ChatDataColumn[],
): ChatDataColumnResolved[] {
  const keys: string[] = [];
  if (columns?.length) keys.push(...columns.map((c) => c.key));
  else for (const r of rows) for (const k of Object.keys(r)) if (!keys.includes(k)) keys.push(k);
  return keys.slice(0, DATA_COLUMNS_MAX).map((key) => {
    const c = columns?.find((x) => x.key === key);
    const values = rows.map((r) => r[key]).filter((v) => v !== null && v !== undefined);
    const numeric = values.length > 0 && values.every((v) => typeof v === 'number');
    return { key, label: c?.label ?? key, format: c?.format ?? (numeric ? 'number' : 'text') };
  });
}

/**
 * What a table or chart shows: inline rows with their columns, or a resolved dataset; then the chart options of the
 * spec (x, series, type) over the dataset's defaults. Series that are not number columns are left out.
 */
export function chatData(
  kind: 'table' | 'chart',
  spec: ChatRequestTableSpec | ChatRequestChartSpec,
  dataset?: ChatDatasetResult,
  generatedAt: string | null = null,
): ChatData {
  const base: ChatDatasetResult = dataset ?? {
    columns: inlineColumns(spec.rows ?? [], spec.columns),
    rows: spec.rows ?? [],
    x: null,
    series: [],
    type: 'bar',
    note: null,
  };
  // Labels and formats of the spec's columns also apply to a dataset's columns.
  const columns = base.columns.map((c) => {
    const own = spec.columns?.find((x) => x.key === c.key);
    return { ...c, ...(own?.label ? { label: own.label } : {}), ...(own?.format ? { format: own.format } : {}) };
  });
  const chart = kind === 'chart' ? (spec as ChatRequestChartSpec) : undefined;
  const has = (k: string | undefined) => (k ? columns.some((c) => c.key === k) : false);
  const x = (chart?.x && has(chart.x) ? chart.x : null) ?? base.x ?? columns[0]?.key ?? null;
  const numeric = (k: string) => columns.find((c) => c.key === k)?.format !== 'text' && k !== x;
  const wanted = chart?.series?.filter((k) => has(k) && numeric(k));
  const series = (
    wanted?.length ? wanted : base.series.length ? base.series : columns.map((c) => c.key).filter(numeric)
  ).slice(0, CHART_SERIES_MAX);
  const xFormat = columns.find((c) => c.key === x)?.format;
  const type = chart?.type ?? (dataset ? base.type : xFormat === 'time' ? 'line' : 'bar');
  return { columns, rows: base.rows, x, series, type, generated_at: generatedAt, note: base.note };
}

/** `shown: Run stats`, `shown: 12 rows` — the one-line summary of a shown table or chart. */
export function dataSummary(spec: ChatRequestTableSpec | ChatRequestChartSpec | undefined): string {
  if (!spec) return 'shown';
  return spec.dataset ? `shown: ${DATASET_LABELS[spec.dataset.name]}` : `shown: ${spec.rows?.length ?? 0} rows`;
}
