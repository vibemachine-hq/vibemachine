/**
 * Format-drift conformance (SPEC §17.31, task 217): the output schema the mock CLIs emit and the adapters rely on, per
 * provider, and a checker that compares real CLI output with it. Drift = an event type (or item/content/subtype
 * variant) the schema does not know, a required field that is missing, or a field whose JSON type changed. Extra
 * fields are not drift (the CLIs add fields all the time; the adapters ignore them). Lines that do not start with `{`
 * are ignored like the adapters ignore them (warnings on a merged stderr); a line that starts with `{` but is no JSON
 * object is drift (`malformed`).
 *
 * The schema is checked against the committed fixtures (recorded and synthetic) and against the mock's own output in
 * tests, so a re-recorded fixture with drift — or a mock change the adapters do not expect — fails CI; after a tool
 * update the node runs one cheap real call per CLI through it (packages/node/src/conformance.ts).
 */
import type { Harness } from './index.js';

/**
 * JSON type of a field: `string`, `number`, `boolean`, `object`, `array`, `null`, alternatives joined by `|`; a
 * leading `?` makes the field optional (checked only when present).
 */
export type FieldSpec = string;

export interface ShapeSchema {
  /** Dotted paths from the shape's root (`message.content`). */
  fields: Readonly<Record<string, FieldSpec>>;
  nested?: readonly NestedSchema[];
}

/** Discriminated sub-shapes: the object (or each element of the array, or each value of the map) at `at`. */
export interface NestedSchema {
  /** Dotted path; '' = the shape itself (e.g. Claude `system` events by `subtype`). */
  at: string;
  /** Discriminator field of the sub-shape; omitted for maps whose values all follow `kinds['*']`. */
  by?: string;
  kinds: Readonly<Record<string, ShapeSchema>>;
  /** Unknown discriminator values are fine (not drift). */
  open?: boolean;
  /** `at` is a map (object) whose values are checked, not an array. */
  map?: boolean;
}

export interface OutputSchema {
  /** The CLI (a provider's harness, VM-1153). */
  provider: Harness;
  /** Event shapes by `type`; a key may list several types (`item.started|item.completed`). */
  events: Readonly<Record<string, ShapeSchema>>;
}

const MODEL_USAGE: ShapeSchema = {
  fields: {
    inputTokens: 'number',
    outputTokens: 'number',
    cacheReadInputTokens: 'number',
    cacheCreationInputTokens: 'number',
    thinkingTokens: '?number',
    costUSD: '?number',
  },
};

/** Claude Code `--output-format stream-json --verbose` (what `src/claude.ts` parses and `testkit/claude.mjs` emits). */
export const CLAUDE_OUTPUT_SCHEMA: OutputSchema = {
  provider: 'claude',
  events: {
    system: {
      fields: { subtype: 'string', session_id: 'string' },
      nested: [
        {
          at: '',
          by: 'subtype',
          open: true,
          kinds: {
            init: { fields: { cwd: 'string', model: 'string', tools: 'array', mcp_servers: '?array' } },
            // Context compaction (task VM-77).
            status: { fields: { status: 'string|null' } },
            compact_boundary: {
              fields: {
                compact_metadata: 'object',
                'compact_metadata.trigger': 'string',
                'compact_metadata.pre_tokens': 'number',
              },
            },
          },
        },
      ],
    },
    assistant: {
      fields: {
        message: 'object',
        'message.content': 'array',
        'message.model': '?string',
        session_id: 'string',
        parent_tool_use_id: 'string|null',
        error: '?string',
      },
      nested: [
        {
          at: 'message.content',
          by: 'type',
          kinds: {
            text: { fields: { text: 'string' } },
            thinking: { fields: { thinking: 'string' } },
            redacted_thinking: { fields: {} },
            tool_use: { fields: { id: 'string', name: 'string', input: 'object' } },
          },
        },
      ],
    },
    user: {
      fields: {
        message: 'object',
        'message.content': 'array|string',
        session_id: 'string',
        parent_tool_use_id: 'string|null',
      },
      nested: [
        {
          at: 'message.content',
          by: 'type',
          kinds: {
            tool_result: { fields: { tool_use_id: 'string', content: 'string|array', is_error: '?boolean' } },
            text: { fields: { text: 'string' } },
          },
        },
      ],
    },
    rate_limit_event: {
      fields: {
        rate_limit_info: 'object',
        'rate_limit_info.status': 'string',
        'rate_limit_info.resetsAt': '?number',
        'rate_limit_info.rateLimitType': '?string',
        session_id: 'string',
      },
    },
    result: {
      fields: {
        subtype: 'string',
        is_error: 'boolean',
        session_id: 'string',
        num_turns: 'number',
        result: '?string',
        errors: '?array',
        total_cost_usd: 'number',
        usage: 'object',
        modelUsage: 'object',
        model_usage_since_last_result: '?object',
      },
      nested: [
        { at: 'modelUsage', map: true, kinds: { '*': MODEL_USAGE } },
        { at: 'model_usage_since_last_result', map: true, kinds: { '*': MODEL_USAGE } },
      ],
    },
  },
};

/** Codex `exec --json` (what `src/codex.ts` parses and `testkit/codex.mjs` emits). */
export const CODEX_OUTPUT_SCHEMA: OutputSchema = {
  provider: 'codex',
  events: {
    'thread.started': { fields: { thread_id: 'string' } },
    'turn.started': { fields: {} },
    'turn.completed': {
      fields: {
        usage: 'object',
        'usage.input_tokens': 'number',
        'usage.cached_input_tokens': 'number',
        'usage.output_tokens': 'number',
        'usage.reasoning_output_tokens': '?number',
        'usage.cache_write_input_tokens': '?number',
      },
    },
    'turn.failed': { fields: { error: 'object', 'error.message': 'string' } },
    error: { fields: { message: 'string' } },
    'item.started|item.updated|item.completed': {
      fields: { item: 'object', 'item.id': 'string', 'item.type': 'string' },
      nested: [
        {
          at: 'item',
          by: 'type',
          kinds: {
            agent_message: { fields: { text: 'string' } },
            reasoning: { fields: { text: 'string' } },
            command_execution: {
              fields: { command: 'string', aggregated_output: 'string', exit_code: 'number|null', status: 'string' },
            },
            file_change: { fields: { changes: 'array', status: 'string' } },
            mcp_tool_call: {
              fields: { server: 'string', tool: 'string', arguments: '?object|null', status: 'string' },
            },
            web_search: { fields: { query: 'string' } },
            todo_list: { fields: { items: 'array' } },
            error: { fields: { message: 'string' } },
          },
        },
      ],
    },
  },
};

/**
 * opencode 2.4.x `run --format json` (task VM-1153; what `src/opencode.ts` parses), built from the recordings in
 * `test/fixtures/opencode`. Every event carries `type`, `timestamp` and `sessionID`; step/text/tool events a `part`.
 */
export const OPENCODE_OUTPUT_SCHEMA: OutputSchema = {
  provider: 'opencode',
  events: {
    step_start: { fields: { timestamp: 'number', sessionID: 'string', part: 'object', 'part.type': 'string' } },
    tool_use: {
      fields: {
        timestamp: 'number',
        sessionID: 'string',
        part: 'object',
        'part.tool': 'string',
        'part.state': 'object',
        'part.state.status': 'string',
        'part.state.input': '?object',
      },
    },
    text: { fields: { timestamp: 'number', sessionID: 'string', part: 'object', 'part.text': 'string' } },
    step_finish: {
      fields: {
        timestamp: 'number',
        sessionID: 'string',
        part: 'object',
        'part.reason': 'string',
        'part.cost': '?number',
        'part.tokens': 'object',
        'part.tokens.input': 'number',
        'part.tokens.output': 'number',
        'part.tokens.reasoning': '?number',
        'part.tokens.cache': 'object',
        'part.tokens.cache.read': 'number',
        'part.tokens.cache.write': 'number',
      },
    },
    retry: {
      fields: {
        timestamp: 'number',
        sessionID: 'string',
        attempt: 'number',
        nextRetryAt: '?number',
        error: 'object',
        'error.type': 'string',
        'error.message': 'string',
        'error.status': '?number',
        'error.retryAfterMs': '?number',
      },
    },
    error: {
      fields: {
        timestamp: 'number',
        sessionID: '?string',
        error: 'object',
        'error.type': 'string',
        'error.message': 'string',
        'error.status': '?number',
      },
    },
  },
};

export const OUTPUT_SCHEMAS: Readonly<Record<Harness, OutputSchema>> = {
  claude: CLAUDE_OUTPUT_SCHEMA,
  codex: CODEX_OUTPUT_SCHEMA,
  opencode: OPENCODE_OUTPUT_SCHEMA,
};

export type DriftKind = 'unknown_event' | 'unknown_variant' | 'missing_field' | 'wrong_type' | 'malformed';

export interface DriftIssue {
  kind: DriftKind;
  /** Event type, with the variant: `assistant`, `assistant message.content[tool_use]`, `item.completed item[error]`. */
  event: string;
  /** Field path (dotted; `[]` for array elements, `{}` for map values). */
  path?: string;
  expected?: string;
  /** JSON type (or variant value) found. */
  actual?: string;
  /** First line (1-based) with this issue. */
  line: number;
  /** Lines with this issue. */
  count: number;
}

export interface ConformanceReport {
  provider: Harness;
  ok: boolean;
  /** JSON events checked. */
  events: number;
  /** Lines ignored (empty or not starting with `{`). */
  ignored: number;
  /** Event types seen (in order of first appearance). */
  types: string[];
  drift: DriftIssue[];
}

/** Compares real CLI output (JSON lines) with the mock's output schema of the provider. */
export function checkConformance(
  provider: Harness,
  lines: string | readonly string[],
  schema: OutputSchema = OUTPUT_SCHEMAS[provider],
): ConformanceReport {
  const all = typeof lines === 'string' ? lines.split('\n') : lines;
  const issues = new Map<string, DriftIssue>();
  const types: string[] = [];
  let events = 0;
  let ignored = 0;
  const shapes = new Map<string, ShapeSchema>();
  for (const [key, shape] of Object.entries(schema.events)) for (const t of key.split('|')) shapes.set(t, shape);

  all.forEach((raw, i) => {
    const line = i + 1;
    const add = (issue: Omit<DriftIssue, 'line' | 'count'>) => {
      const key = `${issue.kind}\0${issue.event}\0${issue.path ?? ''}\0${issue.actual ?? ''}`;
      const seen = issues.get(key);
      if (seen) seen.count++;
      else issues.set(key, { ...issue, line, count: 1 });
    };
    const t = raw.trim();
    if (!t.startsWith('{')) {
      ignored++;
      return;
    }
    let ev: unknown;
    try {
      ev = JSON.parse(t);
    } catch {
      ev = undefined;
    }
    if (!isObj(ev)) {
      add({ kind: 'malformed', event: '<line>', actual: t.length > 80 ? `${t.slice(0, 80)}…` : t });
      return;
    }
    events++;
    const type = typeof ev.type === 'string' ? ev.type : `<${typeOf(ev.type)}>`;
    if (!types.includes(type)) types.push(type);
    const shape = shapes.get(type);
    if (!shape) {
      add({ kind: 'unknown_event', event: type, actual: type });
      return;
    }
    checkShape(ev, shape, type, '', add);
  });

  const drift = [...issues.values()];
  return { provider, ok: drift.length === 0, events, ignored, types, drift };
}

function checkShape(
  value: Record<string, unknown>,
  shape: ShapeSchema,
  event: string,
  prefix: string,
  add: (issue: Omit<DriftIssue, 'line' | 'count'>) => void,
): void {
  for (const [path, spec] of Object.entries(shape.fields)) {
    const optional = spec.startsWith('?');
    const allowed = (optional ? spec.slice(1) : spec).split('|');
    const found = get(value, path);
    const full = prefix + path;
    if (found === undefined) {
      if (!optional) add({ kind: 'missing_field', event, path: full, expected: allowed.join('|') });
      continue;
    }
    const actual = typeOf(found);
    if (!allowed.includes(actual)) add({ kind: 'wrong_type', event, path: full, expected: allowed.join('|'), actual });
  }
  for (const n of shape.nested ?? []) {
    const at = n.at ? get(value, n.at) : value;
    const base = n.at ? `${prefix}${n.at}` : prefix.replace(/\.$/, '');
    const items: [string, unknown][] = n.map
      ? isObj(at)
        ? Object.values(at).map((v) => [`${base}{}`, v])
        : []
      : Array.isArray(at)
        ? at.map((v) => [`${base}[]`, v])
        : n.at === ''
          ? [[base, at]]
          : isObj(at)
            ? [[base, at]]
            : [];
    for (const [where, item] of items) {
      if (!isObj(item)) {
        add({ kind: 'wrong_type', event, path: where, expected: 'object', actual: typeOf(item) });
        continue;
      }
      if (n.map || !n.by) {
        const kind = n.kinds['*'];
        if (kind) checkShape(item, kind, event, `${where}.`, add);
        continue;
      }
      const variant = item[n.by];
      const label = `${event}${where ? ` ${where}` : ''}`;
      if (typeof variant !== 'string') {
        add({ kind: 'missing_field', event: label, path: `${where ? `${where}.` : ''}${n.by}`, expected: 'string' });
        continue;
      }
      const kind = n.kinds[variant];
      if (!kind) {
        if (!n.open)
          add({ kind: 'unknown_variant', event: label, path: `${where ? `${where}.` : ''}${n.by}`, actual: variant });
        continue;
      }
      checkShape(item, kind, `${label}[${variant}]`, where ? `${where}.` : '', add);
    }
  }
}

/** One line per issue, for logs and inbox items. */
export function formatDrift(issues: readonly DriftIssue[]): string[] {
  return issues.map((d) => {
    const times = d.count > 1 ? ` (${d.count}×, first on line ${d.line})` : ` (line ${d.line})`;
    switch (d.kind) {
      case 'unknown_event':
        return `unknown event type "${d.actual}"${times}`;
      case 'unknown_variant':
        return `unknown ${d.path} "${d.actual}" in ${d.event}${times}`;
      case 'missing_field':
        return `missing ${d.path} (${d.expected}) in ${d.event}${times}`;
      case 'wrong_type':
        return `${d.path} is ${d.actual}, expected ${d.expected}, in ${d.event}${times}`;
      case 'malformed':
        return `malformed JSON line: ${d.actual}${times}`;
    }
  });
}

function get(v: Record<string, unknown>, path: string): unknown {
  let cur: unknown = v;
  for (const key of path.split('.')) {
    if (!isObj(cur)) return undefined;
    cur = cur[key];
  }
  return cur;
}

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
