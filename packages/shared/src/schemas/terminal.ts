/**
 * Terminals (SPEC §14.1, task 480): PTY sessions on nodes the owner attaches to through the master → node tunnel.
 * Docker allocates the PTY (`exec` with a TTY), so nodes need no native module. A terminal lives on its node until it
 * is closed, its shell exits or it was left without a client for `idle_minutes`; the node keeps a scrollback buffer,
 * so a page reload or a network drop re-attaches without losing the screen.
 *
 * Attach protocol (WebSocket `/api/v1/terminals/:id/attach`): the server sends the scrollback, then live output, as
 * **binary** frames; the client sends **text** frames with JSON: `{"t":"i","d":"<input text>"}` (keystrokes, only
 * while the terminal is writable) and `{"t":"r","cols":120,"rows":32}` (resize).
 */
import { z } from 'zod';
import { Timestamp, Ulid } from './common.js';
import { named } from './registry.js';

export const TERMINAL_KINDS = ['run', 'container', 'workspace', 'node'] as const;
export const TerminalKind = z.enum(TERMINAL_KINDS);
export type TerminalKind = z.infer<typeof TerminalKind>;

/** Scrollback the node keeps per terminal (bytes of raw output). */
export const TERMINAL_SCROLLBACK_BYTES = 256 * 1024;
/** Default minutes a terminal survives without an attached client. */
export const TERMINAL_IDLE_MINUTES = 60;

const Cols = z.int().min(10).max(500);
const Rows = z.int().min(4).max(200);

/** What a node reports about one of its terminals. */
export const NodeTerminal = named(
  'NodeTerminal',
  z.object({
    id: Ulid,
    kind: TerminalKind,
    /** The run whose container the shell runs in (kind `run`, or a `container` that belongs to a run). */
    run_id: Ulid.nullable(),
    project_id: Ulid.nullable(),
    /** Container name the shell runs in. */
    container: z.string(),
    /**
     * Kind `workspace` (task 481): the terminal's own branch (`vibem/term-<id>`) in a fresh checkout; commits on it are
     * pushed when the terminal ends.
     */
    branch: z.string().nullable().optional(),
    /** Kind `workspace` with an account (task 496): the account's name. */
    account: z.string().nullable().optional(),
    /** The shell runs as root (a node shell of a root node, a root container user; DESIGN `root` pill). */
    root: z.boolean().optional(),
    cols: Cols,
    rows: Rows,
    idle_minutes: z.int(),
    started_at: Timestamp,
    /** Last time a client attached or detached (idle timeout counts from here when nobody is attached). */
    last_used_at: Timestamp,
    /** Clients attached right now. */
    clients: z.int().min(0),
  }),
);
export type NodeTerminal = z.infer<typeof NodeTerminal>;

export const Terminal = named(
  'Terminal',
  NodeTerminal.extend({
    node_id: Ulid,
    node_name: z.string(),
    /** Whether input is accepted now: always for plain containers; for a run's container only while it is taken over. */
    writable: z.boolean(),
    /** WebSocket path of the attach stream (owner auth): `/api/v1/terminals/<id>/attach`. */
    attach_path: z.string(),
  }),
);
export type Terminal = z.infer<typeof Terminal>;

export const TerminalOpenRequest = named(
  'TerminalOpenRequest',
  z
    .object({
      kind: TerminalKind,
      /** Run id or key (kind `run`): a shell in the run's container; input only while the run is taken over (§6.6). */
      run: z.string().min(1).max(200).optional(),
      /** Container name or id (kind `container`): a shell in a container VibeMachine manages on `node`. */
      container: z.string().min(1).max(256).optional(),
      /**
       * Node name or id (kind `container`, required; kind `workspace`, default the first ready node that has
       * terminals; a run's terminal opens on the run's node).
       */
      node: z.string().min(1).max(200).optional(),
      /** Project id or slug (kind `workspace`): a shell in the project's run image on a fresh checkout. */
      project: z.string().min(1).max(200).optional(),
      /**
       * Provider account (id or name; kind `workspace`, task 496): a node login is locked for the terminal while it is
       * open and mounted like a run's (`claude`/`codex` work by hand), a vault-backed account's auth goes into the
       * shell's env. 409 when another session holds the account.
       */
      account: z.string().min(1).max(200).optional(),
      /** Memory cap of the workspace container in MB (kind `workspace`, default 1024). */
      memory_mb: z.int().min(128).max(16_384).optional(),
      /** Container user for the shell (default: the container's own user). */
      user: z
        .string()
        .regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*(:[A-Za-z0-9_][A-Za-z0-9_.-]*)?$/)
        .max(64)
        .optional(),
      cols: Cols.optional(),
      rows: Rows.optional(),
      idle_minutes: z
        .int()
        .min(1)
        .max(24 * 60)
        .optional(),
    })
    .refine((r) => r.account === undefined || r.kind === 'workspace', {
      message: '`account` is only for kind workspace',
    })
    .refine(
      (r) =>
        r.kind === 'run'
          ? r.run !== undefined
          : r.kind === 'workspace'
            ? r.project !== undefined
            : r.kind === 'node'
              ? r.node !== undefined
              : r.container !== undefined && r.node !== undefined,
      {
        message:
          'kind run needs `run`; kind container needs `container` and `node`; kind workspace needs `project`; kind node needs `node`',
      },
    ),
);
export type TerminalOpenRequest = z.infer<typeof TerminalOpenRequest>;

/** A client → server frame on the attach WebSocket. */
export const TerminalClientFrame = z.discriminatedUnion('t', [
  z.object({ t: z.literal('i'), d: z.string().max(64 * 1024) }),
  z.object({ t: z.literal('r'), cols: Cols, rows: Rows }),
]);
export type TerminalClientFrame = z.infer<typeof TerminalClientFrame>;
