/**
 * Node messages that do not match the schema (VM-2919). One long Docker label once closed a node's channel after every
 * reconnect, with nothing in the log. So a greeted node keeps its channel: {@link repairMessage} saves what is valid of
 * the messages somebody waits for, {@link RejectedMessages} says what was rejected (log, one health item per node).
 */
import { clipInventory, NodeHeartbeat, NodeToMasterMessage, TranscriptEntry, WatchdogEvent } from '@vibem/shared';
import type { HealthItems } from '../inbox/health.js';

type Raw = Record<string, unknown>;
type Issue = { path: PropertyKey[]; code: string; maximum?: unknown };

const isRecord = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);
const has = (o: Raw, k: string) => Object.hasOwn(o, k);

/** Type of a message for the log: only types the protocol knows, a node's own text never. */
export function messageType(raw: unknown): string {
  const type = isRecord(raw) ? raw.type : undefined;
  return typeof type === 'string' && KNOWN_TYPES.has(type) ? type : 'unknown';
}
const KNOWN_TYPES: ReadonlySet<string> = new Set(NodeToMasterMessage.options.map((o) => o.shape.type.value));

/** `inventory.images[3].labels.*`: a segment that is no plain identifier may be a node's data (a label key). */
export function issuePath(path: readonly PropertyKey[]): string {
  let out = '';
  for (const p of path) {
    if (typeof p === 'number') out += `[${p}]`;
    else out += (out ? '.' : '') + (typeof p === 'string' && /^[A-Za-z_]\w{0,63}$/.test(p) ? p : '*');
  }
  return out || '(message)';
}

/** What to do with a message that failed the schema. */
export type Repaired =
  /** Handle this instead. `ack`: what to confirm to the node, the dropped parts included, or it sends them again. */
  | { kind: 'message'; message: NodeToMasterMessage; ack?: number | string[] }
  /** Nothing usable; `ack` as above. */
  | { kind: 'drop'; ack?: { run_id: string; seq: number } | string[] }
  /** The node waits for the answer to its request. */
  | { kind: 'refuse'; answer: 'secrets.result' | 'attachment.end'; request_id: string }
  /** A lost part corrupts the stream: it ends with an error. */
  | { kind: 'fail_stream'; stream_id: string };

/** Free text, safe to cut; cutting an id, branch or sha would make another one of it. */
const TEXT = new Set(['reason', 'message', 'error', 'errors', 'git_errors']);
/** Lists that stay useful when cut. */
const LISTS = new Set(['commits', 'errors', 'git_errors', 'pushed']);

const INVALID_REPORT = 'the node sent an invalid report (see the master log: rejected node message)';

/** Required fields of the reports that must not get lost, for the case that the sent value is unusable. */
function defaults(type: string, now: number): Raw | undefined {
  const at = new Date(now).toISOString();
  switch (type) {
    case 'run.exit':
      return { outcome: 'failed', reason: INVALID_REPORT, exit_code: null, oom: false, killed: false, at };
    case 'run.salvaged':
      return { at, pushed: [], errors: [INVALID_REPORT] };
    case 'run.status':
      return { at, image: null };
    case 'account.login_done':
      return { ok: false, error: INVALID_REPORT };
    case 'command.result':
    case 'docker.result':
      return {};
    default:
      return undefined;
  }
}

/** Cuts the too long text or list at the issue's path in place; false when it is something else. */
function cut(root: Raw, issue: Issue): boolean {
  if (issue.code !== 'too_big' || typeof issue.maximum !== 'number') return false;
  const field = issue.path.findLast((p) => typeof p === 'string') as string | undefined;
  if (field === undefined) return false;
  let parent: unknown = root;
  for (const p of issue.path.slice(0, -1)) {
    if (typeof parent !== 'object' || parent === null || !Object.hasOwn(parent, p)) return false;
    parent = (parent as Record<PropertyKey, unknown>)[p];
  }
  const last = issue.path.at(-1)!;
  if (typeof parent !== 'object' || parent === null || !Object.hasOwn(parent, last)) return false;
  const holder = parent as Record<PropertyKey, unknown>;
  const value = holder[last];
  if ((typeof value === 'string' && TEXT.has(field)) || (Array.isArray(value) && LISTS.has(field))) {
    holder[last] = value.slice(0, issue.maximum);
    return true;
  }
  return false;
}

/** Cuts what may be cut, then replaces the other invalid top-level fields by their default or leaves them out. */
function repairFields(raw: Raw, fallback: Raw): NodeToMasterMessage | null {
  const msg = structuredClone(raw);
  // Each round fixes every reported issue; a cut list can only show issues of what is left of it.
  for (let round = 0; round < 4; round++) {
    const parsed = NodeToMasterMessage.safeParse(msg);
    if (parsed.success) return parsed.data;
    for (const issue of parsed.error.issues as Issue[]) {
      const field = issue.path[0];
      if (typeof field !== 'string') return null;
      if (cut(msg, issue)) continue;
      if (has(fallback, field)) msg[field] = fallback[field];
      else delete msg[field];
    }
  }
  return null;
}

const usableId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 64;

/** The usable rest of a message of a greeted node that failed the schema. */
export function repairMessage(raw: unknown, now: number): Repaired {
  if (!isRecord(raw)) return { kind: 'drop' };
  const type = messageType(raw);
  if (type.startsWith('tunnel.')) {
    return usableId(raw.stream_id) ? { kind: 'fail_stream', stream_id: raw.stream_id } : { kind: 'drop' };
  }
  switch (type) {
    case 'heartbeat': {
      // A heartbeat that is not recorded makes a live node unreachable. A field goes as a whole: half a list of
      // accounts would log the others out.
      const beat: Raw = isRecord(raw.heartbeat) ? { ...raw.heartbeat } : {};
      const checked = NodeHeartbeat.safeParse(beat);
      for (const i of checked.error?.issues ?? []) if (typeof i.path[0] === 'string') delete beat[i.path[0]];
      for (const log of [raw.log, undefined]) {
        const parsed = NodeToMasterMessage.safeParse({ type, heartbeat: beat, ...(log === undefined ? {} : { log }) });
        if (parsed.success) return { kind: 'message', message: parsed.data };
      }
      return { kind: 'drop' };
    }
    case 'run.event': {
      const list: unknown[] = Array.isArray(raw.entries) ? raw.entries : [];
      const seq = Math.max(0, ...list.map((e) => (isRecord(e) && Number.isSafeInteger(e.seq) ? (e.seq as number) : 0)));
      const entries = list.flatMap((e) => TranscriptEntry.safeParse(e).data ?? []);
      // The run id is checked with an entry that is valid for sure.
      const probe = { seq: 1, at: new Date(now).toISOString(), line: '', events: [] };
      const parsed = NodeToMasterMessage.safeParse({ type, run_id: raw.run_id, entries: [probe] });
      if (!parsed.success) return { kind: 'drop' };
      const run_id = raw.run_id as string;
      if (entries.length === 0) return seq > 0 ? { kind: 'drop', ack: { run_id, seq } } : { kind: 'drop' };
      return { kind: 'message', message: { type, run_id, entries }, ack: seq };
    }
    case 'watchdog.events': {
      // At most 100 per message and ack: the node sends what is not confirmed again.
      const list: unknown[] = Array.isArray(raw.events) ? raw.events.slice(0, 100) : [];
      const ids = list.flatMap((e) => (isRecord(e) && usableId(e.id) ? [e.id] : []));
      const events = list.flatMap((e) => WatchdogEvent.safeParse(e).data ?? []);
      if (events.length === 0) return ids.length > 0 ? { kind: 'drop', ack: ids } : { kind: 'drop' };
      return { kind: 'message', message: { type, events }, ack: ids };
    }
    case 'secrets.request':
    case 'attachment.fetch':
      if (!usableId(raw.request_id)) return { kind: 'drop' };
      return {
        kind: 'refuse',
        answer: type === 'secrets.request' ? 'secrets.result' : 'attachment.end',
        request_id: raw.request_id,
      };
    case 'inventory': {
      // A node older than VM-2919 sends Docker's labels and names at any length.
      const parsed = NodeToMasterMessage.safeParse({ type, inventory: clipInventory(raw.inventory) });
      return parsed.success ? { kind: 'message', message: parsed.data } : { kind: 'drop' };
    }
    case 'command.result':
    case 'docker.result': {
      const message = repairFields(raw, {});
      // Without its `result` an ok answer would say something else than the node did.
      const lost = raw.result !== undefined && (message as { result?: unknown } | null)?.result === undefined;
      if (message && !lost) return { kind: 'message', message };
      if (!usableId(raw.request_id)) return { kind: 'drop' };
      const error = { code: 'bad_message', message: 'the node sent an invalid answer' };
      return { kind: 'message', message: { type, request_id: raw.request_id, ok: false, error } };
    }
    default: {
      const fallback = defaults(type, now);
      const message = fallback ? repairFields(raw, fallback) : null;
      return message ? { kind: 'message', message } : { kind: 'drop' };
    }
  }
}

/** One line of the master log: names only, never a value of the message. */
export interface RejectedNodeMessage {
  node_id: string;
  node: string;
  /** Message type (`unknown` when the protocol has none such). */
  message_type: string;
  /** Failing field paths with the schema's issue code. */
  fields: { path: string; code: string }[];
  /** The channel was closed for it (4400). */
  closed: boolean;
  /** Same rejections since the last line. */
  repeated: number;
}

/** The same rejection of a node is logged this often. */
export const REJECTED_LOG_EVERY_MS = 60_000;
/** Rejections with smaller gaps belong together; as long without one, the node is fine again. */
export const REJECTED_QUIET_MS = 3 * 60_000;
/** The health item opens at this many rejections. */
export const REJECTED_ITEM_AFTER = 3;
const MAX_FIELDS = 10;
const MAX_LOG_KEYS = 100;

export const rejectedKey = (nodeId: string) => `node-message-rejected:${nodeId}`;

interface NodeState {
  count: number;
  last: number;
  raised: boolean;
  /** The item is known to be closed; unknown (false) after a master start. */
  clean: boolean;
  logged: Map<string, { at: number; repeated: number }>;
}

export class RejectedMessages {
  private readonly nodes = new Map<string, NodeState>();

  constructor(
    private readonly opts: {
      now: () => number;
      items: () => HealthItems | undefined;
      log?: ((entry: RejectedNodeMessage) => void) | undefined;
    },
  ) {}

  private state(nodeId: string): NodeState {
    let s = this.nodes.get(nodeId);
    if (!s) {
      s = { count: 0, last: -Infinity, raised: false, clean: false, logged: new Map() };
      this.nodes.set(nodeId, s);
    }
    return s;
  }

  /** Counts, logs and reports a rejection; returns the log entry, null when it repeats one logged just now. */
  add(
    node: { id: string; name: string },
    raw: unknown,
    issues: readonly { path: PropertyKey[]; code: string }[],
    closed: boolean,
  ): RejectedNodeMessage | null {
    const now = this.opts.now();
    const s = this.state(node.id);
    s.count = now - s.last < REJECTED_QUIET_MS ? s.count + 1 : 1;
    s.last = now;
    s.clean = false;
    const type = messageType(raw);
    const fields = issues.slice(0, MAX_FIELDS).map((i) => ({ path: issuePath(i.path), code: i.code }));
    const first = fields[0] ?? { path: '(message)', code: 'invalid' };
    const key = `${type} ${first.path.replace(/\[\d+\]/g, '[]')} ${closed}`;
    const seen = s.logged.get(key);
    let entry: RejectedNodeMessage | null = null;
    if (seen && now - seen.at < REJECTED_LOG_EVERY_MS) seen.repeated++;
    else {
      entry = {
        node_id: node.id,
        node: node.name,
        message_type: type,
        fields,
        closed,
        repeated: seen?.repeated ?? 0,
      };
      if (!seen && s.logged.size >= MAX_LOG_KEYS) s.logged.clear();
      s.logged.set(key, { at: now, repeated: 0 });
      this.opts.log?.(entry);
    }
    if (s.count >= REJECTED_ITEM_AFTER && (entry || !s.raised)) {
      s.raised = true;
      this.opts.items()?.raise({
        key: rejectedKey(node.id),
        title: `Node ${node.name}: the master rejects its "${type}" messages`,
        context:
          `The master cannot read "${type}" messages of node ${node.name}: field \`${first.path}\` is invalid (${first.code}). ` +
          (closed
            ? 'It closes the node channel for each one (4400 bad message), so the node keeps reconnecting and its jobs fail. '
            : 'The node stays connected; the invalid parts of these messages are lost. ') +
          'The master log names every rejected field ("rejected node message"). Update the node if it runs another ' +
          'version than the master; otherwise report it as a bug. The item closes by itself once the node has been ' +
          `connected for ${REJECTED_QUIET_MS / 60_000} minutes without a rejected message.`,
        urgency: closed ? 'urgent' : 'normal',
        node_id: node.id,
      });
    }
    return entry;
  }

  /** A heartbeat of a node greeted at `greetedAt`: ends the item once it stayed connected without a rejection. */
  settled(nodeId: string, greetedAt: number): void {
    const now = this.opts.now();
    const s = this.state(nodeId);
    if (s.clean || now - greetedAt < REJECTED_QUIET_MS || now - s.last < REJECTED_QUIET_MS) return;
    this.opts.items()?.resolve(rejectedKey(nodeId), 'the node stays connected and its messages are valid');
    Object.assign(s, { count: 0, raised: false, clean: true });
    s.logged.clear();
  }

  /** The node was removed. */
  forget(nodeId: string): void {
    this.nodes.delete(nodeId);
  }
}
