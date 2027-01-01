/**
 * Transcript model (task 65): turns the normalised transcript of a run (`GET /runs/:id/transcript`, entries of
 * `AgentEvent`s; live `run.event` batches) into display blocks. Normalised events carry no tool results, ids or
 * images, so the optional raw provider lines (`format=raw`) are reduced to `RawFacts` — tool call ids per seq,
 * tool results by id (text, error flag, images), Codex todo lists — and joined in by seq. Pure functions only.
 */
import type {
  AgentUsage,
  ChatRequest,
  ChatRequestKind,
  ChatRequestMessageVerb,
  ConfirmationCard,
  ControllerEvent,
} from '@vibem/shared';
import { diffsOfTool, type DiffFile } from './diff.js';

/** One stored transcript entry in the normalised format. */
export interface TranscriptItem {
  seq: number;
  at: string;
  events: readonly { kind: string; [k: string]: unknown }[];
}

export interface ToolImage {
  mediaType: string;
  /** base64 payload */
  data: string;
}

export interface ToolResult {
  ok: boolean;
  text: string;
  images: ToolImage[];
  exitCode?: number;
}

/** An image or file the owner attached to a message (task 537); the bytes are the run's artifact. */
export interface OwnerAttachment {
  artifactId: string | null;
  name: string;
  mime: string;
  kind: 'image' | 'file';
  size: number;
  path: string;
}

/** Attachment refs of an event or activity payload (`attachments: AttachmentRef[]`); junk is skipped. */
/** One message of an owner bubble that groups queued messages delivered together (task VM-1416). */
export interface OwnerPart {
  key: string;
  text: string;
  by: string | null;
  attachments?: OwnerAttachment[];
}

export function attachmentsOf(v: unknown): OwnerAttachment[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((raw) => {
    const a = obj(raw);
    if (!a || typeof a.name !== 'string') return [];
    return [
      {
        artifactId: typeof a.artifact_id === 'string' ? a.artifact_id : null,
        name: a.name,
        mime: str(a.mime),
        kind: a.kind === 'image' ? ('image' as const) : ('file' as const),
        size: num(a.size),
        path: str(a.path),
      },
    ];
  });
}

export interface Todo {
  text: string;
  status: 'pending' | 'in_progress' | 'completed';
}

/** What the raw lines add to the normalised events. */
export interface RawFacts {
  /** seq → ids of the tool calls of that line, in event order. */
  callIds: Map<number, string[]>;
  /** tool call id → result. */
  results: Map<string, ToolResult>;
  /** Codex todo lists: id → first seq, time and the latest items. */
  todoLists: Map<string, { seq: number; at: string; todos: Todo[] }>;
  /** Highest raw seq folded in. */
  lastSeq: number;
}

export function emptyFacts(): RawFacts {
  return { callIds: new Map(), results: new Map(), todoLists: new Map(), lastSeq: 0 };
}

export type Block =
  | { type: 'message'; key: string; seq: number; at: string; text: string }
  | {
      type: 'tool';
      key: string;
      seq: number;
      at: string;
      name: string;
      /** Display name (`mcp__server__tool` → `server · tool`). */
      label: string;
      /** One-line argument summary. */
      args: string;
      input: unknown;
      /** A VibeMachine tool (`vibem` CLI or the vibem MCP server): orange diamond. */
      vibem: boolean;
      id?: string;
      result?: ToolResult;
      diff?: DiffFile[];
      /** A step of VibeMachine, not the agent's (the workshop wake, VM-772): its own row, never in a tool group. */
      system?: boolean;
    }
  | { type: 'todos'; key: string; seq: number; at: string; todos: Todo[] }
  | {
      type: 'usage';
      key: string;
      seq: number;
      at: string;
      model: string;
      usage: AgentUsage;
      /**
       * Provisional usage of the running turn (task VM-938: `usage_live` per model call, replaced by the turn's usage
       * at its result): counted in the stats, never shown as a row.
       */
      live?: boolean;
    }
  | { type: 'result'; key: string; seq: number; at: string; ok: boolean; summary: string | null }
  | { type: 'limit'; key: string; seq: number; at: string; message: string; resetAt: string | null; reason: string }
  | {
      type: 'error';
      key: string;
      seq: number;
      at: string;
      message: string;
      auth: boolean;
      /** The resume found no conversation (task VM-252): the message went to a fresh session; shown as a note. */
      resumeLost?: boolean;
    }
  | {
      type: 'owner';
      key: string;
      seq: number;
      at: string;
      action: string;
      text: string;
      by: string | null;
      /** Images and files sent with the message (task 537). */
      attachments?: OwnerAttachment[];
      /** A message the session never got (task VM-173): why (`cancelled`, `session ended`). */
      dropped?: string;
      /** The message delivers the answer to a chat request (VM-1150): shown as an answer row, not the raw text. */
      answer?: OwnerAnswer;
      /**
       * Queued messages the session got together as one input (task VM-1416): one bubble, its parts in order; `text`
       * then holds them all.
       */
      parts?: OwnerPart[];
      /** The message's delivery id (`input_id`, task VM-1415): the chat offers Edit on the owner's last one. */
      inputId?: string;
      /** The owner edited it after it was sent (task VM-1415): this is the new version. */
      edited?: boolean;
      /** Replaced by an edited version (task VM-1415): the input id of the new one. */
      supersededBy?: string;
      /** The opening message of a session that continues a lost one (task VM-1771): the lost session's run id. */
      resumedFrom?: string;
      /** The message brought the controller this request from a run (VM-3159), whose card stands for it. */
      eventId?: string;
    }
  /** The owner stopped the reply in progress (task VM-1415): what was written stays above it. */
  | { type: 'stopped'; key: string; seq: number; at: string; by: string }
  /**
   * The answer to a message the owner then edited (task VM-1415): its blocks, collapsed into one row the owner can
   * open; `stopped` when the reply was still being written.
   */
  | { type: 'superseded'; key: string; seq: number; at: string; blocks: Block[]; stopped: boolean }
  | {
      type: 'session';
      key: string;
      seq: number;
      at: string;
      sessionId: string;
      /** The session's slash commands and skills (Claude `init.slash_commands`, task VM-80). */
      commands?: string[];
    }
  /**
   * Context compaction (task VM-77): `compacting` while the CLI summarises the context (`failed` when the turn ended
   * without a boundary), replaced by `compaction` once done: trigger, size before, and the next turn's prompt size
   * (`postTokens`) when known.
   */
  | { type: 'compacting'; key: string; seq: number; at: string; failed: boolean }
  | {
      type: 'compaction';
      key: string;
      seq: number;
      at: string;
      trigger: 'auto' | 'manual';
      preTokens: number | null;
      postTokens: number | null;
    }
  /**
   * A background task of the session ended (task VM-242, events of VM-240): shown where its completion arrived, with
   * the description and command of its start.
   */
  | {
      type: 'background';
      key: string;
      seq: number;
      at: string;
      status: 'completed' | 'failed' | 'killed';
      description: string;
      command: string;
      exitCode: number | null;
      summary: string | null;
    }
  /** The session scheduled its own wake-up (`delaySeconds`) or cancelled it (null) (task VM-242). */
  | { type: 'wakeup'; key: string; seq: number; at: string; delaySeconds: number | null; reason: string }
  /** A request the session sent into its chat (task VM-994): an inline window the owner answers. */
  | { type: 'chat_request'; key: string; seq: number; at: string; request: ChatRequest }
  /** Where a request was asked whose card stands further down, at its answer (task VM-3158). */
  | { type: 'chat_asked'; key: string; seq: number; at: string; request: ChatRequest }
  /**
   * A call of the session that needs the owner's confirmation (task VM-3111): the inbox item as a card; several of one
   * kind are one card (VM-3125).
   */
  | {
      type: 'confirmation';
      key: string;
      seq: number;
      at: string;
      calls: [ConfirmationCard, ...ConfirmationCard[]];
    }
  /** Requests from runs (task VM-3159): one card, or neighbouring ones that need nothing of the owner as one row. */
  | { type: 'worker_events'; key: string; seq: number; at: string; cards: [WorkerCard, ...WorkerCard[]] };

/** A request from a run with the controller's turns on it, which show in its card only. */
export interface WorkerCard {
  event: ControllerEvent;
  steps: Block[];
}

/**
 * A chat request's answer as the session got it (VM-1150): the request (by the input's data, else the message's
 * `[chat request <id> …]` prefix), what happened, and the answer read back from the message; `request` once linked to the
 * stored request (its spec labels the items).
 */
export interface OwnerAnswer {
  requestId: string;
  kind: ChatRequestKind | null;
  verb: ChatRequestMessageVerb;
  title: string;
  summary: string;
  answer: unknown;
  request?: ChatRequest;
}

export type BlockType = Block['type'];

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Most characters of a tool result kept in memory (the raw line itself is capped by the node at 256 KiB). */
export const RESULT_TEXT_MAX = 64 * 1024;

function clip(text: string): string {
  return text.length > RESULT_TEXT_MAX ? `${text.slice(0, RESULT_TEXT_MAX)}\n… (cut)` : text;
}

/**
 * Folds one raw provider line (Claude Code stream-json or Codex `exec --json`) into `facts`. Lines it does not know
 * are ignored, like the adapters do.
 */
export function foldRaw(facts: RawFacts, seq: number, at: string, line: string): void {
  if (seq > facts.lastSeq) facts.lastSeq = seq;
  const t = line.trimStart();
  if (!t.startsWith('{')) return;
  let ev: Json | null;
  try {
    ev = obj(JSON.parse(t));
  } catch {
    return;
  }
  if (!ev) return;
  switch (ev.type) {
    case 'assistant': {
      const content = obj(ev.message)?.content;
      if (!Array.isArray(content)) return;
      const ids = content
        .map(obj)
        .filter((c) => c?.type === 'tool_use' && typeof c.name === 'string')
        .map((c) => str(c!.id));
      if (ids.length) facts.callIds.set(seq, ids);
      return;
    }
    case 'user': {
      const content = obj(ev.message)?.content;
      if (!Array.isArray(content)) return;
      for (const raw of content) {
        const c = obj(raw);
        if (c?.type !== 'tool_result' || typeof c.tool_use_id !== 'string') continue;
        const texts: string[] = [];
        const images: ToolImage[] = [];
        const parts = typeof c.content === 'string' ? [{ type: 'text', text: c.content }] : c.content;
        if (Array.isArray(parts)) {
          for (const p of parts.map(obj)) {
            if (p?.type === 'text') texts.push(str(p.text));
            else if (p?.type === 'image') {
              const src = obj(p.source);
              if (src?.type === 'base64' && typeof src.data === 'string')
                images.push({ mediaType: str(src.media_type) || 'image/png', data: src.data });
            }
          }
        }
        facts.results.set(c.tool_use_id, { ok: c.is_error !== true, text: clip(texts.join('\n')), images });
      }
      return;
    }
    case 'item.started':
    case 'item.updated':
    case 'item.completed': {
      const item = obj(ev.item);
      const id = str(item?.id);
      if (!item || !id) return;
      const started = ev.type === 'item.started';
      switch (item.type) {
        case 'command_execution':
        case 'mcp_tool_call':
          if (started) facts.callIds.set(seq, [id]);
          else if (ev.type === 'item.completed') facts.results.set(id, codexResult(item));
          return;
        case 'file_change':
        case 'web_search':
          if (ev.type === 'item.completed') {
            facts.callIds.set(seq, [id]);
            if (item.type === 'file_change')
              facts.results.set(id, { ok: str(item.status) !== 'failed', text: '', images: [] });
          }
          return;
        case 'todo_list': {
          const todos = Array.isArray(item.items)
            ? item.items
                .map(obj)
                .flatMap((x): Todo[] =>
                  x ? [{ text: str(x.text), status: x.completed === true ? 'completed' : 'pending' }] : [],
                )
            : [];
          // The first open item is the one in progress.
          const first = todos.find((x) => x.status === 'pending');
          if (first && todos.some((x) => x.status === 'completed')) first.status = 'in_progress';
          const prev = facts.todoLists.get(id);
          facts.todoLists.set(id, { seq: prev?.seq ?? seq, at: prev?.at ?? at, todos });
          return;
        }
        default:
          return;
      }
    }
    default:
      return;
  }
}

function codexResult(item: Json): ToolResult {
  if (item.type === 'command_execution') {
    const code = typeof item.exit_code === 'number' ? item.exit_code : undefined;
    return {
      ok: str(item.status) !== 'failed' && (code === undefined || code === 0),
      text: clip(str(item.aggregated_output)),
      images: [],
      ...(code !== undefined ? { exitCode: code } : {}),
    };
  }
  const error = obj(item.error);
  const result = obj(item.result);
  const texts: string[] = [];
  const images: ToolImage[] = [];
  const content = result?.content;
  if (Array.isArray(content)) {
    for (const p of content.map(obj)) {
      if (p?.type === 'text') texts.push(str(p.text));
      else if (p?.type === 'image' && typeof p.data === 'string')
        images.push({ mediaType: str(p.mimeType) || str(p.mime_type) || 'image/png', data: p.data });
    }
  }
  if (error) texts.push(str(error.message));
  return { ok: !error && str(item.status) !== 'failed', text: clip(texts.join('\n')), images };
}

/** `mcp__playwright__browser_navigate` → `playwright · browser_navigate`. */
export function toolLabel(name: string): string {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? `${m[1]} · ${m[2]}` : name;
}

function oneLine(s: string, max = 160): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** The one-line argument summary of a tool call (DESIGN `ToolCallRow`). */
export function toolArgs(name: string, input: unknown): string {
  const i = obj(input);
  if (!i) return input === undefined ? '' : oneLine(String(JSON.stringify(input)));
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const v = i[k];
      if (typeof v === 'string' && v.trim()) return v;
      if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v.join(' ');
    }
    return '';
  };
  let s = '';
  switch (name) {
    case 'Bash':
    case 'shell':
      s = pick('command', 'cmd');
      break;
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      s = pick('file_path', 'notebook_path', 'path');
      break;
    case 'Grep':
      s = [pick('pattern'), pick('path', 'glob')].filter(Boolean).join('  in ');
      break;
    case 'Glob':
      s = pick('pattern');
      break;
    case 'WebFetch':
    case 'WebSearch':
    case 'web_search':
      s = pick('url', 'query');
      break;
    case 'Task':
    case 'Agent':
      s = pick('description', 'prompt');
      break;
    case 'TodoWrite':
      s = Array.isArray(i.todos) ? `${i.todos.length} todo${i.todos.length === 1 ? '' : 's'}` : '';
      break;
    case 'apply_patch': {
      const files = diffsOfTool(name, input) ?? [];
      s = files.map((f) => f.path).join(', ');
      break;
    }
    default:
      break;
  }
  if (!s) {
    const first = Object.values(i).find((v) => typeof v === 'string' && v.trim());
    s = typeof first === 'string' ? first : Object.keys(i).length ? JSON.stringify(i) : '';
  }
  return oneLine(s);
}

function isVibem(name: string, input: unknown): boolean {
  if (/^mcp__vibem(-mcp)?__/.test(name)) return true;
  if (name === 'Bash' || name === 'shell') return /^\s*(bash -lc ['"])?vibem\s/.test(str(obj(input)?.command));
  return false;
}

function todosOf(input: unknown): Todo[] | null {
  const list = obj(input)?.todos;
  if (!Array.isArray(list)) return null;
  return list.map(obj).flatMap((t): Todo[] => {
    if (!t) return [];
    const status = str(t.status);
    return [
      {
        text: str(t.content) || str(t.text),
        status: status === 'completed' || status === 'in_progress' ? status : 'pending',
      },
    ];
  });
}

const ZERO_USAGE: AgentUsage = { input: 0, output: 0, cache_read: 0, cache_write: 0, requests: 0 };

function addUsage(a: AgentUsage, b: AgentUsage): AgentUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cache_read: a.cache_read + b.cache_read,
    cache_write: a.cache_write + b.cache_write,
    requests: a.requests + b.requests,
  };
}

/** Display blocks of the transcript, in seq order; raw facts add tool results, ids and Codex todo lists. */
export function buildBlocks(items: readonly TranscriptItem[], facts: RawFacts = emptyFacts()): Block[] {
  const out: Block[] = [];
  const todoAt = [...facts.todoLists.entries()].sort((a, b) => a[1].seq - b[1].seq);
  let ti = 0;
  let lastText = '';
  // Index of an open `compacting` marker (task VM-77).
  let pending = -1;
  // Background tasks by id: what their start said, for the completion line (task VM-242).
  const started = new Map<string, { description: string; command: string }>();
  /** Task id → the tool-use id its call started under (VM-387). */
  const taskIds = new Map<string, string>();
  // Live usage (task VM-938): the running turn's calls (the last call per stream, replaced by a later report of the
  // same call), what earlier calls of the turn added, and what turns without a result left (a new session settles).
  const liveCalls = new Map<string, { id: string; usage: AgentUsage }>();
  let liveTurn = ZERO_USAGE;
  let liveSettled = ZERO_USAGE;
  const liveAt: { last: { seq: number; at: string } | null } = { last: null };
  const flushTodos = (beforeSeq: number) => {
    while (ti < todoAt.length && todoAt[ti]![1].seq < beforeSeq) {
      const [id, t] = todoAt[ti++]!;
      out.push({ type: 'todos', key: `todo-${id}`, seq: t.seq, at: t.at, todos: t.todos });
    }
  };
  for (const item of items) {
    flushTodos(item.seq);
    const ids = facts.callIds.get(item.seq) ?? [];
    let toolIndex = 0;
    item.events.forEach((ev, n) => {
      const key = `${item.seq}:${n}`;
      const base = { key, seq: item.seq, at: item.at };
      switch (ev.kind) {
        case 'text': {
          const text = str(ev.text);
          if (text.trim()) out.push({ type: 'message', ...base, text });
          lastText = text.trim();
          return;
        }
        case 'tool': {
          const name = str(ev.name) || '?';
          const id = ids[toolIndex++];
          const todos = name === 'TodoWrite' ? todosOf(ev.input) : null;
          if (todos) {
            out.push({ type: 'todos', ...base, todos });
            return;
          }
          const result = id ? facts.results.get(id) : undefined;
          const diff = diffsOfTool(name, ev.input);
          out.push({
            type: 'tool',
            ...base,
            name,
            label: toolLabel(name),
            args: toolArgs(name, ev.input),
            input: ev.input,
            vibem: isVibem(name, ev.input),
            ...(id ? { id } : {}),
            ...(result ? { result } : {}),
            ...(diff && diff.length ? { diff } : {}),
          });
          return;
        }
        case 'usage_live': {
          const u = obj(ev.usage) ?? {};
          const usage: AgentUsage = {
            input: num(u.input),
            output: num(u.output),
            cache_read: num(u.cache_read),
            cache_write: num(u.cache_write),
            requests: 1,
          };
          const stream = str(ev.stream);
          const before = liveCalls.get(stream);
          const id = str(ev.id);
          if (before && before.id !== id) liveTurn = addUsage(liveTurn, before.usage);
          liveCalls.set(stream, { id, usage });
          liveAt.last = { seq: item.seq, at: item.at };
          return;
        }
        case 'usage': {
          liveCalls.clear();
          liveTurn = ZERO_USAGE;
          const u = obj(ev.usage) ?? {};
          out.push({
            type: 'usage',
            ...base,
            model: str(ev.model),
            usage: {
              input: num(u.input),
              output: num(u.output),
              cache_read: num(u.cache_read),
              cache_write: num(u.cache_write),
              requests: num(u.requests),
              ...(typeof u.reasoning === 'number' ? { reasoning: u.reasoning } : {}),
              ...(typeof u.cost_usd === 'number' ? { cost_usd: u.cost_usd } : {}),
            },
          });
          return;
        }
        case 'result': {
          // The failed result of a resume that found no conversation adds nothing to its note (task VM-252).
          const prev = out[out.length - 1];
          if (ev.ok === false && prev?.type === 'error' && prev.resumeLost) return;
          // A turn refused on a usage limit answered nothing: its limit notice says it all (task VM-645).
          if (ev.ok === false && limitSinceResult(out)) return;
          const summary = typeof ev.summary === 'string' && ev.summary.trim() ? ev.summary : null;
          // Claude repeats the last message as the result; show it once.
          const dup = summary !== null && lastText === summary.trim();
          out.push({ type: 'result', ...base, ok: ev.ok !== false, summary: dup ? null : summary });
          return;
        }
        case 'limit': {
          // One refused turn reports its limit up to three times (rate-limit event, the CLI's error message, the
          // result): one notice, with the reset time any of them knew (task VM-645).
          const prev = out[out.length - 1];
          if (prev?.type === 'limit') {
            if (!prev.resetAt && typeof ev.resetAt === 'string') prev.resetAt = ev.resetAt;
            return;
          }
          out.push({
            type: 'limit',
            ...base,
            message: str(ev.message),
            resetAt: typeof ev.resetAt === 'string' ? ev.resetAt : null,
            reason: str(ev.reason) || 'usage',
          });
          return;
        }
        case 'error':
          out.push({
            type: 'error',
            ...base,
            message: str(ev.message),
            auth: ev.reason === 'auth',
            ...(ev.reason === 'resume_not_found' ? { resumeLost: true } : {}),
          });
          return;
        case 'owner':
          out.push({
            type: 'owner',
            ...base,
            action: str(ev.action) || 'note',
            text: str(ev.text),
            by: typeof ev.by === 'string' ? ev.by : null,
            ...(Array.isArray(ev.attachments) ? { attachments: attachmentsOf(ev.attachments) } : {}),
          });
          return;
        case 'session':
          // Claude reports its session at every turn: only a new process ends a turn without its result (VM-2329).
          if (ev.newProcess === true) {
            liveSettled = addUsage(
              liveSettled,
              [...liveCalls.values()].reduce((a, c) => addUsage(a, c.usage), liveTurn),
            );
            liveCalls.clear();
            liveTurn = ZERO_USAGE;
          }
          out.push({
            type: 'session',
            ...base,
            sessionId: str(ev.sessionId),
            ...(Array.isArray(ev.commands)
              ? { commands: ev.commands.filter((c): c is string => typeof c === 'string' && c.length > 0) }
              : {}),
          });
          return;
        case 'compacting':
          if (pending < 0) {
            pending = out.length;
            out.push({ type: 'compacting', ...base, failed: false });
          }
          return;
        case 'compaction': {
          // The boundary replaces its pending marker (one divider per compaction).
          if (pending >= 0) out.splice(pending, 1);
          pending = -1;
          const pre = typeof ev.preTokens === 'number' ? ev.preTokens : null;
          out.push({
            type: 'compaction',
            ...base,
            trigger: ev.trigger === 'manual' ? 'manual' : 'auto',
            preTokens: pre,
            postTokens: null,
          });
          return;
        }
        case 'background_task': {
          // A notification naming only the task id (a Monitor event or expiry, VM-387) belongs to the call started
          // under its tool-use id.
          const id = started.has(str(ev.id)) ? str(ev.id) : (taskIds.get(str(ev.id)) ?? str(ev.id));
          if (str(ev.taskId)) taskIds.set(str(ev.taskId), id);
          const known = started.get(id) ?? { description: '', command: '' };
          const description = str(ev.description) || known.description;
          const command = str(ev.command) || known.command;
          started.set(id, { description, command });
          const status = str(ev.status);
          if (status === 'completed' || status === 'failed' || status === 'killed') {
            out.push({
              type: 'background',
              ...base,
              status,
              description,
              command,
              exitCode: typeof ev.exitCode === 'number' ? ev.exitCode : null,
              summary: str(ev.summary).trim() || null,
            });
          }
          return;
        }
        case 'wakeup_scheduled':
          out.push({
            type: 'wakeup',
            ...base,
            delaySeconds: typeof ev.delaySeconds === 'number' ? ev.delaySeconds : null,
            reason: str(ev.reason),
          });
          return;
        default:
          return;
      }
    });
  }
  flushTodos(Number.POSITIVE_INFINITY);
  const blocks = withPostTokens(out);
  const live = [...liveCalls.values()].reduce((a, c) => addUsage(a, c.usage), addUsage(liveSettled, liveTurn));
  if (liveAt.last && live.input + live.output + live.cache_read + live.cache_write > 0)
    blocks.push({ type: 'usage', key: 'usage-live', ...liveAt.last, model: '', usage: live, live: true });
  return blocks;
}

/**
 * A compaction's resulting size (task VM-77): the prompt of the next turn after it (input + cache read + cache write
 * of its first usage report).
 */
function withPostTokens(blocks: Block[]): Block[] {
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    if (b.type !== 'compaction') continue;
    for (let j = i + 1; j < blocks.length; j++) {
      const n = blocks[j]!;
      if (n.type === 'compaction') break;
      if (n.type === 'usage') {
        blocks[i] = { ...b, postTokens: n.usage.input + n.usage.cache_read + n.usage.cache_write };
        break;
      }
    }
  }
  return blocks;
}

/**
 * Pending compaction state of a chat (task VM-77): a `/compact` the owner sent with nothing after it yet shows as
 * `compacting` while the session is live; a `compacting` marker whose turn ended (a result or an error) without a
 * boundary is `failed`, or dropped when the turn succeeded (the CLI had nothing to compact).
 */
export function withCompactionState(blocks: readonly Block[], live: boolean): Block[] {
  const out: Block[] = [];
  let open = -1;
  for (const b of blocks) {
    if (b.type === 'compacting') open = out.length;
    else if (b.type === 'compaction') open = -1;
    else if (open >= 0 && (b.type === 'result' || b.type === 'error')) {
      const marker = out[open] as Extract<Block, { type: 'compacting' }>;
      if (b.type === 'error' || !b.ok) out[open] = { ...marker, failed: true };
      else out.splice(open, 1);
      open = -1;
    }
    out.push(b);
  }
  if (live && open < 0) {
    const last = out.at(-1);
    if (last?.type === 'owner' && /^\/compact\b/.test(last.text.trim())) {
      out.push({ type: 'compacting', key: `compact-${last.key}`, seq: last.seq, at: last.at, failed: false });
    }
  }
  return out;
}

export interface Compaction {
  count: number;
  /** Start of a running compaction. */
  pendingSince: string | null;
}

/**
 * Compactions of a session and a running one (task VM-77); the context size itself comes from the master, which
 * resets it at a compaction (task VM-78).
 */
export function compactionsOf(blocks: readonly Block[]): Compaction {
  let count = 0;
  let pendingSince: string | null = null;
  for (const b of blocks) {
    if (b.type === 'compaction') {
      count++;
      pendingSince = null;
    } else if (b.type === 'compacting') pendingSince = b.failed ? null : b.at;
  }
  return { count, pendingSince };
}

/** The provider's own slash commands of a session (task VM-80): the latest session event that lists them. */
export function sessionCommandsOf(blocks: readonly Block[]): string[] {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]!;
    if (b.type === 'session' && b.commands?.length) return b.commands;
  }
  return [];
}

export interface TranscriptStats {
  messages: number;
  tools: number;
  errors: number;
  input: number;
  output: number;
  cache: number;
  cost: number | null;
}

/** Counters for the transcript header. */
export function statsOf(blocks: readonly Block[]): TranscriptStats {
  const s: TranscriptStats = { messages: 0, tools: 0, errors: 0, input: 0, output: 0, cache: 0, cost: null };
  for (const b of blocks.flatMap((x) => (x.type === 'worker_events' ? x.cards.flatMap((c) => c.steps) : [x]))) {
    if (b.type === 'message') s.messages++;
    else if (b.type === 'tool') {
      s.tools++;
      if (b.result && !b.result.ok) s.errors++;
    } else if (b.type === 'error') s.errors++;
    else if (b.type === 'usage') {
      s.input += b.usage.input;
      s.output += b.usage.output;
      s.cache += b.usage.cache_read + b.usage.cache_write;
      if (b.usage.cost_usd !== undefined) s.cost = (s.cost ?? 0) + b.usage.cost_usd;
    }
  }
  return s;
}

/** Short result line of a tool row: `ok · 12 lines`, `exit 1`, `error`. */
export function resultSummary(r: ToolResult): string {
  const lines = r.text ? r.text.replace(/\n$/, '').split('\n').length : 0;
  const parts: string[] = [];
  if (!r.ok) parts.push(r.exitCode !== undefined ? `exit ${r.exitCode}` : 'error');
  else parts.push('ok');
  if (lines) parts.push(`${lines} line${lines === 1 ? '' : 's'}`);
  if (r.images.length) parts.push(`${r.images.length} image${r.images.length === 1 ? '' : 's'}`);
  return parts.join(' · ');
}

/** Rough height of a message's pictures: the fixed preview height, with a carousel's caption and arrows. */
const PICTURES_HEIGHT = 340;

/** Rough height of a block before it was measured (px), for the virtual list. */
export function estimateHeight(b: Block, width = 720): number {
  const perLine = Math.max(30, Math.floor(width / 7.4));
  const lines = (text: string) => text.split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / perLine)), 0);
  switch (b.type) {
    case 'message':
      return 16 + Math.min(lines(b.text), 400) * 19;
    case 'todos':
      return 40 + b.todos.length * 22;
    case 'result':
      return b.summary ? 44 + Math.min(lines(b.summary), 200) * 19 : 36;
    case 'owner':
      if (b.parts?.length) return 40 + b.parts.reduce((n, p) => n + 12 + Math.min(lines(p.text), 40) * 19, 0);
      return (
        64 + (b.attachments?.some((a) => a.kind === 'image') ? PICTURES_HEIGHT : 0) + (b.attachments?.length ? 28 : 0)
      );
    case 'limit':
    case 'error':
      return 64;
    case 'compaction':
    case 'compacting':
    case 'stopped':
      return 44;
    case 'superseded':
      return 44;
    case 'background':
      return b.summary ? 58 : 38;
    default:
      return 38;
  }
}

/** Only the live entries after `lastSeq`, in order (live batches may repeat or overlap the loaded pages). */
export function appendItems(items: readonly TranscriptItem[], fresh: readonly TranscriptItem[]): TranscriptItem[] {
  const last = items.length ? items[items.length - 1]!.seq : 0;
  const add = fresh.filter((e) => e.seq > last && e.events.length > 0).sort((a, b) => a.seq - b.seq);
  return add.length ? [...items, ...add] : (items as TranscriptItem[]);
}

// ── tool call groups (VM-51) ─────────────────────────────────────────────────

export type ToolBlock = Extract<Block, { type: 'tool' }>;

/** Consecutive tool calls between two messages, shown as one collapsible row. */
export interface ToolGroup {
  type: 'group';
  key: string;
  seq: number;
  at: string;
  tools: ToolBlock[];
}

/** Day separator before the first item of each local calendar day (task VM-72); labelled at render time. */
export interface DaySeparator {
  type: 'day';
  key: string;
  seq: number;
  at: string;
}

export type ViewItem = Block | ToolGroup | DaySeparator;

/** Fewest consecutive tool calls that become a group (a single call stays a plain row). */
export const GROUP_MIN = 2;

/**
 * Runs of at least {@link GROUP_MIN} consecutive tool calls become one {@link ToolGroup}; anything else (a message, a
 * todo list, usage, an owner note, …) ends a run. The group's key is stable while it grows (its first call's key).
 */
export function groupTools(blocks: readonly Block[], min = GROUP_MIN): ViewItem[] {
  const out: ViewItem[] = [];
  let run: ToolBlock[] = [];
  const flush = () => {
    if (run.length >= min) {
      const first = run[0]!;
      out.push({ type: 'group', key: `g-${first.key}`, seq: first.seq, at: first.at, tools: run });
    } else out.push(...run);
    run = [];
  };
  for (const b of blocks) {
    if (b.type === 'tool' && !b.system) run.push(b);
    else {
      flush();
      out.push(b);
    }
  }
  flush();
  return out;
}

/**
 * Simple mode's chat transcript (VM-2203): the conversation, not the session. Session lines, per-turn usage and a
 * finished turn without a summary go (a failed turn and a summary stay), and every run of tool calls folds into one
 * "n steps" row, even a single call ({@link groupTools} with 1) — except failed calls, which are never folded: they
 * split the run and stay rows of their own.
 */
export function plainItems(blocks: readonly Block[]): ViewItem[] {
  const kept = blocks.filter(
    (b) => b.type !== 'session' && b.type !== 'usage' && !(b.type === 'result' && b.ok && !b.summary),
  );
  const out: ViewItem[] = [];
  let part: Block[] = [];
  const flush = () => {
    out.push(...groupTools(part, 1));
    part = [];
  };
  for (const b of kept) {
    if (b.type === 'tool' && b.result && !b.result.ok) {
      flush();
      out.push(b);
    } else part.push(b);
  }
  flush();
  return out;
}

export interface GroupSummary {
  count: number;
  /** `Bash ×4, Read ×2, Edit` — by count, then first use. */
  names: string;
  /** First call to the last call's start (ms). */
  durationMs: number;
  failed: number;
}

export function groupSummary(tools: readonly ToolBlock[]): GroupSummary {
  const counts = new Map<string, number>();
  for (const t of tools) counts.set(t.label, (counts.get(t.label) ?? 0) + 1);
  const names = [...counts]
    .map(([label, n], i) => ({ label, n, i }))
    .sort((a, b) => b.n - a.n || a.i - b.i)
    .map(({ label, n }) => (n > 1 ? `${label} ×${n}` : label))
    .join(', ');
  const start = Date.parse(tools[0]?.at ?? '');
  const end = Date.parse(tools.at(-1)?.at ?? '');
  return {
    count: tools.length,
    names,
    durationMs: Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : 0,
    failed: tools.filter((t) => t.result && !t.result.ok).length,
  };
}

/** Local calendar day of an ISO time (the browser's zone). */
function localDay(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

/**
 * Inserts a {@link DaySeparator} before the first item and wherever the local day changes (task VM-72). Keys are the
 * day itself, so they stay stable while the transcript grows.
 */
export function withDays(items: readonly ViewItem[]): ViewItem[] {
  const out: ViewItem[] = [];
  let day: string | null = null;
  for (const it of items) {
    const d = localDay(it.at);
    if (d && d !== day) {
      out.push({ type: 'day', key: `day-${d}`, seq: it.seq, at: it.at });
      day = d;
    }
    out.push(it);
  }
  return out;
}

/**
 * Collapses the answer to each message the owner edited (task VM-1415): the blocks after a superseded owner message up
 * to the message that replaced it (else the next message of a person) become one `superseded` block. Stats still count
 * them (the caller keeps the flat list for those).
 */
export function withSuperseded(blocks: readonly Block[]): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < blocks.length) {
    const b = blocks[i]!;
    out.push(b);
    i++;
    if (b.type !== 'owner' || !b.supersededBy) continue;
    const by = b.supersededBy;
    let j = i;
    const ends = (x: Block) =>
      x.type === 'owner' && (x.inputId === by || (x.action === 'message' && x.by !== 'system' && !x.supersededBy));
    while (j < blocks.length && !ends(blocks[j]!)) j++;
    // Requests from runs are not part of the answer (VM-3159): they stay beside it.
    const answer = blocks.slice(i, j);
    const inner = answer.filter((x) => x.type !== 'worker_events');
    if (inner.length) {
      const first = inner[0]!;
      out.push({
        type: 'superseded',
        key: `superseded-${b.key}`,
        seq: first.seq,
        at: first.at,
        blocks: inner,
        stopped: inner.some((x) => x.type === 'stopped'),
      });
    }
    out.push(...answer.filter((x) => x.type === 'worker_events'));
    i = j;
  }
  return out;
}

/** Whether a usage-limit block came after the last turn result (the current turn hit a limit; task VM-645). */
function limitSinceResult(out: readonly Block[]): boolean {
  for (let i = out.length - 1; i >= 0; i--) {
    const b = out[i]!;
    if (b.type === 'result') return false;
    if (b.type === 'limit') return true;
  }
  return false;
}
