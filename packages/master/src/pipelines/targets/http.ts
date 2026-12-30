/**
 * The `http` pipeline target (SPEC §17.45.2, task VM-848): one request sent by the master. Placeholders
 * (`{{vars.X}}`, `{{trigger.ref}}`, `{{steps.s.outputs.k}}`) are filled for their position: URL-encoded in the URL,
 * as they are in headers (a CR or LF fails the step), JSON-escaped in the body. Header values may be vault secrets
 * (`{secret: NAME}`). Redirects are not followed (a 3xx is the answer). The status and the first 4 KiB of the answer
 * go into the step log (redacted before the cut, then by the executor); the step succeeds when the status is one of `expect_status`
 * (default 200) and outputs `status=<code>`. Abort (timeout, cancel, shutdown) aborts the request. `via_node`
 * (VM-1151, `via-node.ts`): the same request, prepared here, is sent from a container on that node.
 */
import type { PipelineStep } from '@vibem/shared';
import { buildFields } from '../build-fields.js';
import type {
  PipelineStepContext,
  PipelineStepResult,
  PipelineTargetPipeline,
  PipelineTargetRunner,
} from '../targets.js';
import { httpViaNode, viaNodeProblem, type NodeTransport } from './via-node.js';

/** Bytes of the answer that reach the log. */
export const HTTP_LOG_BYTES = 4096;
/**
 * Bytes read past the head so a secret crossing the cut is whole when the answer is redacted (VM-1272): the cut is made
 * after redaction. Vault values are far shorter.
 */
export const HTTP_LOG_OVERLAP = 64 * 1024;

/** The log lines of an answer's head: redacted first, then cut to {@link HTTP_LOG_BYTES} (VM-1272). */
export function answerHead(ctx: Pick<PipelineStepContext, 'redact'>, raw: string, more: boolean): string {
  if (!raw) return '';
  const cut = more || Buffer.byteLength(raw) > HTTP_LOG_BYTES;
  let text = ctx.redact(raw);
  if (cut) text = new TextDecoder().decode(Buffer.from(text).subarray(0, HTTP_LOG_BYTES)).replace(/\uFFFD$/, '');
  return `${text}${text.endsWith('\n') ? '' : '\n'}${cut ? '… (answer cut at 4 KiB)\n' : ''}`;
}
const DEFAULT_TIMEOUT_S = 30;
const PLACEHOLDER = /\{\{\s*([^}]*?)\s*\}\}/g;

export interface HttpTargetOptions {
  /** fetch (tests may pass their own). */
  fetch?: typeof fetch;
  /** Requests `via_node` (VM-1151): the node target's `script.run`; without it such steps are refused. */
  node?: NodeTransport;
}

type HttpSettings = NonNullable<PipelineStep['target']['http']>;

function settings(step: PipelineStep): HttpSettings {
  const t = step.target.http;
  if (!t) throw new Error(`step ${step.name} is not an http step`);
  return t;
}

/** The value of one placeholder path for a step, or an error naming it. */
export function placeholderValue(path: string, ctx: Pick<PipelineStepContext, 'env' | 'outputs' | 'run'>): string {
  const parts = path.split('.');
  const fail = () => new Error(`placeholder {{${path}}} has no value in this run`);
  if (parts[0] === 'vars' && parts.length === 2) {
    const v = ctx.env[parts[1]!];
    if (v === undefined) throw fail();
    return v;
  }
  if (parts[0] === 'trigger' && parts.length === 2) {
    const t = ctx.run.trigger;
    const field = parts[1]!;
    const v =
      field === 'type'
        ? t.type
        : field === 'ref'
          ? t.ref
          : field === 'sha'
            ? t.sha
            : field === 'event_seq'
              ? t.event_seq
              : (t.data as Record<string, unknown>)[field];
    if (v === null || v === undefined) return '';
    return typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);
  }
  if (parts[0] === 'steps' && parts.length === 4 && parts[2] === 'outputs') {
    const v = ctx.outputs[parts[1]!]?.[parts[3]!];
    if (v === undefined) throw fail();
    return v;
  }
  if (parts[0] === 'builds' && parts.length === 3) {
    const b = ctx.run.builds?.find((x) => x.name === parts[1]);
    const v = b && (buildFields(b) as Record<string, string>)[parts[2]!];
    if (v === undefined) throw fail();
    return v;
  }
  throw new Error(`{{${path}}} is not a placeholder (vars.*, trigger.*, builds.*, steps.<step>.outputs.*)`);
}

/** `text` with every placeholder replaced by `escape(value)`. */
export function fill(
  text: string,
  ctx: Pick<PipelineStepContext, 'env' | 'outputs' | 'run'>,
  escape: (v: string) => string,
): string {
  return text.replace(PLACEHOLDER, (_m, path: string) => escape(placeholderValue(path, ctx)));
}

const jsonEscape = (v: string) => JSON.stringify(v).slice(1, -1);

/** A JSON body object with placeholders filled in its string values (and keys). */
function fillJson(value: unknown, ctx: Pick<PipelineStepContext, 'env' | 'outputs' | 'run'>): unknown {
  if (typeof value === 'string') return fill(value, ctx, (v) => v);
  if (Array.isArray(value)) return value.map((v) => fillJson(v, ctx));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [fill(k, ctx, (x) => x), fillJson(v, ctx)]));
  }
  return value;
}

export class HttpTarget implements PipelineTargetRunner {
  constructor(private readonly opts: HttpTargetOptions = {}) {}

  validate(step: PipelineStep, pipeline?: PipelineTargetPipeline): string[] {
    const t = settings(step);
    const via = viaNodeProblem(t.via_node, pipeline ? pipeline.project_id : '', this.opts.node);
    return via ? [via] : [];
  }

  async run(ctx: PipelineStepContext): Promise<PipelineStepResult> {
    const t = settings(ctx.step);
    const problems = this.validate(ctx.step, { id: ctx.run.pipeline_id, project_id: ctx.run.project_id, name: '' });
    if (problems.length) throw new Error(`http: ${problems.join('; ')}`);
    const method = t.method ?? 'GET';
    const url = fill(t.url, ctx, encodeURIComponent);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`the URL is not valid after its placeholders were filled`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('the URL must be http or https');
    if (parsed.username || parsed.password) throw new Error('no credentials in URLs (use a header with a secret)');
    const headers = new Headers();
    for (const [name, value] of Object.entries(t.headers ?? {})) {
      const v = typeof value === 'string' ? fill(value, ctx, (x) => x) : ctx.secret(value.secret);
      if (/[\r\n]/.test(v)) throw new Error(`header ${name}: the value has a line break`);
      headers.set(name, v);
    }
    let body: string | undefined;
    if (typeof t.body === 'string') body = fill(t.body, ctx, jsonEscape);
    else if (t.body !== undefined) {
      body = JSON.stringify(fillJson(t.body, ctx));
      if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    }
    if (body !== undefined && (method === 'GET' || method === 'HEAD'))
      throw new Error(`a ${method} request takes no body`);
    const timeoutS = t.timeout_seconds ?? DEFAULT_TIMEOUT_S;
    const expected = t.expect_status ?? [200];
    const shown = `${method} ${parsed.origin}${parsed.pathname}${parsed.search ? '?…' : ''}`;
    if (t.via_node && this.opts.node) {
      ctx.log(`vibem: ${shown} from node ${t.via_node}\n`);
      return httpViaNode(
        this.opts.node,
        ctx,
        t.via_node,
        {
          method,
          url: parsed.href,
          headers: [...headers],
          body: body ?? null,
          timeoutS,
          expected,
          max: HTTP_LOG_BYTES + HTTP_LOG_OVERLAP,
        },
        shown,
        (raw) => answerHead(ctx, raw, false),
      );
    }
    ctx.log(`vibem: ${shown}\n`);
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(timeoutS * 1000)]);
    let res: Response;
    try {
      res = await (this.opts.fetch ?? fetch)(parsed, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        redirect: 'manual',
        signal,
      });
    } catch (err) {
      if (ctx.signal.aborted) throw new Error('aborted', { cause: err });
      const e = err as Error & { cause?: { code?: string; message?: string } };
      if (e.name === 'TimeoutError') throw new Error(`no answer within ${timeoutS} s`, { cause: err });
      throw new Error(`the request failed: ${e.cause?.code ?? e.cause?.message ?? e.message}`, { cause: err });
    }
    const head = await readHead(res, HTTP_LOG_BYTES + HTTP_LOG_OVERLAP).catch(() => ({ text: '', more: false }));
    const ok = expected.includes(res.status);
    const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    ctx.log(
      `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}${location ? ` (redirect to ${location} not followed)` : ''}` +
        `${ok ? '' : ` — expected ${expected.join(' or ')}`}\n`,
    );
    if (head.text) ctx.log(answerHead(ctx, head.text, head.more));
    return {
      exit_code: ok ? 0 : 1,
      output: `status=${res.status}\n`,
      // The step's error names the status, not a made-up exit code (VM-1252).
      ...(ok ? {} : { error: `HTTP ${res.status}, expected ${expected.join(' or ')}` }),
    };
  }
}

/** The first `max` bytes of the body as text, and whether there was more; the rest is not read. */
async function readHead(res: Response, max: number): Promise<{ text: string; more: boolean }> {
  if (!res.body) return { text: '', more: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let more = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
      if (size > max) {
        more = true;
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const buf = Buffer.concat(chunks).subarray(0, max);
  return { text: new TextDecoder('utf-8', { fatal: false }).decode(buf), more };
}
