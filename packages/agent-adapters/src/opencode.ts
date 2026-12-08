/**
 * opencode adapter (task VM-1153; harness choice VM-823, `docs/proposals/VM-823-ai-harnesses.md` §5): the harness of
 * the `gemini` and `openrouter` providers. Runs `opencode run --standalone --format json --auto --model <p/m>` with
 * the prompt on stdin (opencode reads it when no message argument is given; argv would cap it at 128 KiB) and
 * `--session <id>` to resume. `--standalone` gives the process a private server instead of the shared background
 * service; `--auto` approves tool permissions (runs are sandboxed by their container).
 *
 * Config goes in through `OPENCODE_CONFIG_CONTENT` (provider options such as OpenRouter's routing, VM-1314, and the
 * run's MCP servers: VM-1154), with
 * autoupdate, the models.dev fetch and the repo's own `opencode.json` switched off, so a run's behaviour depends on
 * VibeMachine's config only.
 *
 * Output (opencode 2.4.5, fixtures in `test/fixtures/opencode`): one JSON event per line with `type` and `sessionID`:
 * `step_start`, `tool_use` (`part.tool`, `part.state.input`), `text` (`part.text`), `step_finish` (`part.reason`
 * `tool-calls`|`stop`|…, `part.tokens`, `part.cost`), `retry` (opencode retries a failed call by itself, with
 * `error.type` such as `provider.rate-limit` and `retryAfterMs`) and `error` (`error.type` such as `provider.auth`,
 * `provider.no-route`; the CLI exits 1). A rate-limit `retry` is reported as a `limit`, and the node stops the CLI
 * (it would otherwise wait for `nextRetryAt`). The stream names no model: `usage` carries `model: ''` = the run's
 * model, like Codex. `--session` of an unknown id creates that session, so there is no "resume not found".
 *
 * No steer and no live user messages: `opencode run` reads stdin once. Effort is not passed: opencode's `#variant` is
 * model-specific, so the run's effort has no portable mapping (`effortLevels` is empty: any value is accepted).
 */
import type { AgentCommand, AgentEvent, AgentRunSpec, ProviderAdapter } from '@vibem/shared';
import { isAuthFailure, limitFromText } from './limits.js';

export interface OpencodeAdapterOptions {
  /** CLI binary (default `opencode`). */
  bin?: string;
  /**
   * opencode provider id put before a bare model name (`gemini-3-pro` → `google/gemini-3-pro`); a model that already
   * names its provider (`google/…`, `openrouter/…`) is passed as is.
   */
  modelProvider?: string;
  /**
   * Model ids of this provider have a slash of their own (OpenRouter's `<vendor>/<model>`, VM-1313): a model is prefixed
   * unless it starts with `<modelProvider>/`, and the run's model is declared under `provider.<id>.models` — opencode
   * 2.4.5 allows only the models of the key's `/models/user` list plus declared ones (others → `provider.no-route`).
   */
  nestedModelIds?: boolean;
  /** Base config merged under the run's own (`spec.opencodeConfig`). */
  config?: Readonly<Record<string, unknown>>;
  /** Clock for reset times in limit messages. */
  now?: () => Date;
}

/** Env that keeps a run independent of opencode's own update, model catalog fetch and the repo's `opencode.json`. */
export const OPENCODE_ENV: Readonly<Record<string, string>> = {
  OPENCODE_DISABLE_AUTOUPDATE: '1',
  OPENCODE_DISABLE_MODELS_FETCH: '1',
  OPENCODE_DISABLE_PROJECT_CONFIG: '1',
};

/**
 * opencode's `provider.openrouter.options` for a run's OpenRouter routing (VM-1314): opencode 2.4.5 sends
 * `options.provider` as the request's `provider` object (`order`, `data_collection`) and `options.preset` as its
 * `preset` (measured against a fake OpenRouter, `test/fixtures/opencode/README.md`). No routing = `data_collection: deny`.
 */
export function openrouterOptions(
  routing: { order?: readonly string[]; preset?: string; data_collection?: 'allow' | 'deny' } | undefined,
): Record<string, unknown> {
  return {
    provider: {
      ...(routing?.order?.length ? { order: [...routing.order] } : {}),
      data_collection: routing?.data_collection ?? 'deny',
    },
    ...(routing?.preset ? { preset: routing.preset } : {}),
  };
}

/** Rate-limit and quota errors of a `retry`/`error` event. */
const LIMIT_TYPES = new Set(['provider.rate-limit', 'provider.quota']);

type Json = Record<string, unknown>;

export class OpencodeAdapter implements ProviderAdapter {
  readonly name = 'opencode';
  readonly capabilities = {
    resume: true,
    structuredOutput: true,
    usage: true,
    mcp: true, // inline `mcp` config (VM-1154)
    skills: false,
    effortLevels: [] as readonly string[],
  };
  private readonly bin: string;
  private readonly now: () => Date;

  constructor(private readonly opts: OpencodeAdapterOptions = {}) {
    this.bin = opts.bin ?? 'opencode';
    this.now = opts.now ?? (() => new Date());
  }

  /** `provider/model` as opencode's `--model` takes it. */
  modelOf(model: string): string {
    if (!model.trim()) throw new Error('opencode: a model is required');
    const p = this.opts.modelProvider;
    if (!p || model.startsWith(`${p}/`) || (model.includes('/') && !this.opts.nestedModelIds)) return model;
    return `${p}/${model}`;
  }

  /**
   * `provider.<id>.models.<model>` for a nested-id provider and the run's provider options (`spec.providerOptions`,
   * VM-1314) under `provider.<id>.options`, merged into the run's own provider config.
   */
  private declared(
    model: string,
    config: Record<string, unknown>,
    options: Readonly<Record<string, unknown>> | undefined,
  ): Record<string, unknown> {
    const p = this.opts.modelProvider;
    const withOptions = !!p && !!options && Object.keys(options).length > 0;
    if (!p || (!this.opts.nestedModelIds && !withOptions)) return config;
    const providers = obj(config.provider) ?? {};
    let mine: Record<string, unknown> = { ...obj(providers[p]) };
    if (withOptions) mine = { ...mine, options: { ...obj(mine.options), ...options } };
    if (this.opts.nestedModelIds) {
      const id = this.modelOf(model).slice(p.length + 1);
      mine = { ...mine, models: { ...obj(mine.models), [id]: obj(obj(mine.models)?.[id]) ?? {} } };
    }
    return { ...config, provider: { ...providers, [p]: mine } };
  }

  command(spec: AgentRunSpec): AgentCommand {
    if (spec.mcpConfigPath) throw new Error('opencode: MCP servers go into opencodeConfig.mcp, not a config file');
    const config = this.declared(
      spec.model,
      {
        autoupdate: false,
        share: 'disabled',
        ...this.opts.config,
        ...spec.opencodeConfig,
      },
      spec.providerOptions,
    );
    const env: Record<string, string> = {
      ...spec.env,
      ...OPENCODE_ENV,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    };
    const argv = [
      this.bin,
      'run',
      '--standalone',
      '--format',
      'json',
      '--auto',
      '--model',
      this.modelOf(spec.model),
      // A new session gets a title, which saves opencode's own title-generation call (one model request per run,
      // measured with 2.4.5); a resumed one has its title already.
      ...(spec.resumeSessionId ? ['--session', spec.resumeSessionId] : ['--title', `vibem run ${spec.runId}`]),
      // Attached images (task 537): the saved copies in the workspace.
      ...(spec.images ?? []).filter((img) => img.path).flatMap((img) => ['--file', img.path]),
    ];
    return { argv, env, stdin: spec.prompt };
  }

  parse(line: string): AgentEvent[] {
    const ev = parseJson(line);
    if (!ev) return [];
    const part = obj(ev.part);
    switch (ev.type) {
      case 'step_start':
        return typeof ev.sessionID === 'string' ? [{ kind: 'session', sessionId: ev.sessionID }] : [];
      case 'tool_use': {
        const tool = str(part?.tool);
        return tool ? [{ kind: 'tool', name: tool, input: obj(part?.state)?.input }] : [];
      }
      case 'text': {
        const text = str(part?.text);
        return text.trim() ? [{ kind: 'text', text }] : [];
      }
      case 'step_finish':
        return part ? stepFinish(part) : [];
      case 'retry':
        return this.retry(ev);
      case 'error':
        return this.error(obj(ev.error));
      default:
        return [];
    }
  }

  /** A rate limit or exhausted quota/credits → `limit`; other retries (5xx, timeouts) opencode handles itself. */
  private retry(ev: Json): AgentEvent[] {
    const err = obj(ev.error);
    if (!err) return [];
    const type = str(err.type);
    const status = num(err.status);
    const message = str(err.message) || type || 'provider limit';
    if (status === 402) return [{ kind: 'limit', message, reason: 'credits' }];
    if (!LIMIT_TYPES.has(type) && status !== 429) return [];
    const at = num(ev.timestamp);
    const after = num(err.retryAfterMs);
    const next = num(ev.nextRetryAt);
    const resetMs = after > 0 && at > 0 ? at + after : next > 0 ? next : 0;
    const fromText = resetMs ? null : limitFromText(message, this.now());
    return [
      {
        kind: 'limit',
        message,
        reason: type === 'provider.quota' ? 'credits' : 'usage',
        ...(resetMs
          ? { resetAt: new Date(resetMs).toISOString() }
          : fromText?.resetAt
            ? { resetAt: fromText.resetAt }
            : {}),
      },
    ];
  }

  /** The run's final error (the CLI exits 1): auth, limit or a plain error, then a failed result. */
  private error(err: Json | null): AgentEvent[] {
    const type = str(err?.type);
    const status = num(err?.status);
    const message = str(err?.message) || type || 'opencode error';
    let first: AgentEvent;
    if (type === 'provider.auth' || status === 401 || status === 403 || isAuthFailure(message)) {
      first = { kind: 'error', message, reason: 'auth' };
    } else if (LIMIT_TYPES.has(type) || status === 429 || status === 402) {
      first = { kind: 'limit', message, reason: status === 402 || type === 'provider.quota' ? 'credits' : 'usage' };
    } else {
      first = { kind: 'error', message };
    }
    return [first, { kind: 'result', ok: false, summary: message }];
  }
}

/**
 * A step's usage (one model call): opencode keeps uncached input, output, reasoning and cache read/write apart, like
 * the normalised schema (SPEC §17.8). `cost` (USD from its model catalog) is kept when positive; the master prices by
 * its own table otherwise. The context is the call's prompt plus its output. `stop` ends the turn.
 */
function stepFinish(part: Json): AgentEvent[] {
  const t = obj(part.tokens);
  const out: AgentEvent[] = [];
  if (t) {
    const cache = obj(t.cache);
    const input = num(t.input);
    const output = num(t.output);
    const reasoning = num(t.reasoning);
    const cacheRead = num(cache?.read);
    const cacheWrite = num(cache?.write);
    const cost = num(part.cost);
    out.push({
      kind: 'usage',
      model: '',
      usage: {
        input,
        output,
        cache_read: cacheRead,
        cache_write: cacheWrite,
        requests: 1,
        ...(reasoning > 0 ? { reasoning } : {}),
        ...(cost > 0 ? { cost_usd: cost } : {}),
      },
    });
    const tokens = input + cacheRead + cacheWrite + output;
    if (tokens > 0) out.push({ kind: 'context', tokens });
  }
  const reason = str(part.reason);
  if (reason === 'stop') out.push({ kind: 'result', ok: true });
  else if (reason === 'length') out.push({ kind: 'result', ok: false, summary: 'the model hit its output limit' });
  else if (reason === 'content-filter')
    out.push({ kind: 'result', ok: false, summary: 'blocked by the content filter' });
  return out;
}

function parseJson(line: string): Json | null {
  const t = line.trim();
  if (!t.startsWith('{')) return null;
  try {
    return obj(JSON.parse(t));
  } catch {
    return null;
  }
}

function obj(v: unknown): Json | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}
