/**
 * Slash commands of the controller and chat views (task VM-80): the base set's registry entries and the pure parts of
 * their handlers (`/status` text, `/model` and `/effort` arguments), and the system lines that show their results in
 * the chat — local to the page, never messages to the agent.
 */
import {
  findModel,
  MODEL_CATALOG,
  PROVIDER_EFFORTS,
  retiredModel,
  retiredModelNotice,
  type Account,
  type CatalogModel,
  type Node,
  type Run,
  type UiMode,
} from '@vibem/shared';
import { api } from '../../lib/api.js';
import { tokens, usd } from '../../ui/format.js';
import { plainTerm } from '../../ui/simple.js';
import type { SlashCommand } from '../../ui/slash.js';

export interface BuiltinState {
  /** The session is running or idle. */
  open: boolean;
  /** A manual chat (it ends with `/stop`; its model is fixed); else a controller. */
  chat: boolean;
  hasRun: boolean;
  /** The view offers Fresh context. */
  refresh: boolean;
  /** The view offers Compact (VM-79) and whether it can now. */
  compact: boolean;
  canCompact: boolean;
  provider: string | null;
  /** Project whose config holds the controller's model/effort (the Controller's internal project too). */
  configProject: string | null;
  /** The composer takes files. */
  attach: boolean;
  /** Simple mode says machine for node (VM-2980); default expert. */
  mode?: UiMode;
}

/** The base set (task VM-80) with what makes each unavailable here and now. */
export function builtinCommands(s: BuiltinState): SlashCommand[] {
  const noSession = s.hasRun ? 'the session is not running or idle' : 'no session yet — send a message first';
  const b = (name: string, description: string, unavailable: string | null = null, args?: string): SlashCommand => ({
    name,
    description,
    source: 'builtin',
    unavailable,
    ...(args ? { args } : {}),
  });
  return [
    b('help', 'List the commands'),
    b(
      'status',
      `Session info: state, provider, model, effort, context, cost, ${plainTerm('node', s.mode ?? 'expert')}`,
    ),
    b(
      'fresh',
      'Fresh context: end the session after a summary; the next message starts a fresh one',
      !s.refresh ? 'a chat has no Fresh context — start a new chat' : !s.open ? noSession : null,
    ),
    b(
      'compact',
      'Compact the context in place; optionally say what to keep',
      !s.compact
        ? 'not offered here'
        : !s.open
          ? noSession
          : !s.canCompact
            ? `${s.provider ?? 'this'} sessions cannot compact in place — use /fresh`
            : null,
      '[what to keep]',
    ),
    b('stop', s.chat ? 'End the chat; its commits merge' : 'Stop the session (no summary)', s.open ? null : noSession),
    b(
      'model',
      s.chat ? 'Show the model of this chat' : "Show or change the controller's model (from the next session)",
      null,
      '[model]',
    ),
    b(
      'effort',
      s.chat ? 'Show the effort of this chat' : "Show or change the controller's effort (from the next session)",
      null,
      '[level]',
    ),
    b('attach', 'Attach files (same as the paperclip)', s.attach ? null : 'this chat takes no files'),
  ];
}

export type SettingResult =
  | { kind: 'show'; body: string[] }
  | { kind: 'error'; body: string[] }
  | { kind: 'set'; value: string | null; body: string[] };

/**
 * `/model [model]` and `/effort [level]`: without an argument the current value and the choices; with one the value
 * to store in the project's `models.controller.<provider>` cell (VM-1675; `default` removes the override). A chat's model and effort are
 * fixed for its run.
 */
export function settingCommand(
  key: 'model' | 'effort',
  args: string,
  ctx: { run: Pick<Run, 'provider' | 'model' | 'effort'> | null; chat: boolean },
  catalog: readonly CatalogModel[] = MODEL_CATALOG,
): SettingResult {
  const provider = ctx.run?.provider ?? null;
  const current = ctx.run ? (key === 'model' ? ctx.run.model : ctx.run.effort || 'default') : null;
  const choices = provider
    ? key === 'model'
      ? catalog.filter((m) => m.provider === provider).map((m) => m.id)
      : PROVIDER_EFFORTS[provider]
    : key === 'model'
      ? catalog.map((m) => m.id)
      : [...new Set([...PROVIDER_EFFORTS.claude, ...PROVIDER_EFFORTS.codex])];
  const fixed = `A chat keeps the ${key} it started with — start a new chat to use another.`;
  const value = args.split(/\s+/)[0] ?? '';
  if (!value) {
    return {
      kind: 'show',
      body: [
        current ? `This session: ${current}${provider ? ` (${provider})` : ''}.` : 'No session yet.',
        ctx.chat
          ? fixed
          : `Choices: ${choices.join(', ')}, default (the project's setting). Change with /${key} <${key === 'model' ? 'model' : 'level'}>.`,
      ],
    };
  }
  if (ctx.chat) return { kind: 'error', body: [fixed] };
  if (value === 'default') {
    return {
      kind: 'set',
      value: null,
      body: [`Controller ${key} reset to the default — applies from the next controller session.`],
    };
  }
  if (key === 'effort') {
    if (!(choices as readonly string[]).includes(value)) {
      return {
        kind: 'error',
        body: [`Unknown effort "${value}"${provider ? ` for ${provider}` : ''}. Choices: ${choices.join(', ')}.`],
      };
    }
  } else if (retiredModel(value)) {
    // A retired model (VM-1725) would fail the next session.
    return { kind: 'error', body: [`${retiredModelNotice(retiredModel(value)!)}. Choices: ${choices.join(', ')}.`] };
  } else if (provider) {
    const other = findModel(value, null, catalog);
    if (other && other.provider !== provider) {
      return {
        kind: 'error',
        body: [
          `${value} is a ${other.provider} model; this controller runs ${provider}. Choices: ${choices.join(', ')}.`,
        ],
      };
    }
  }
  return {
    kind: 'set',
    value,
    body: [
      `Controller ${key} set to ${value} — applies from the next controller session${current ? `; this one keeps ${current}` : ''}. /fresh starts one now.`,
    ],
  };
}

/** `/status` of a session, given its node and account names when known. */
export function statusText(
  run: Run | null,
  m: { used: number; window: number | null; threshold: number | null; compacted: number },
  names: { node?: string | null; account?: string | null } = {},
  mode: UiMode = 'expert',
): string[] {
  if (!run) return ['No session yet — your next message starts one.'];
  const cost = run.usage ? `${usd(run.usage.cost_usd)}${run.usage.cost_estimated ? ' (estimated)' : ''}` : 'n/a';
  return [
    `State: ${run.status}`,
    `Provider: ${run.provider}${run.account_id ? ` · account ${names.account ?? run.account_id}` : ''}`,
    `Model: ${run.model} · effort ${run.effort || 'default'}`,
    `Context: ${tokens(m.used)}${m.window ? ` / ${tokens(m.window)}` : ''}${m.threshold ? ` · refresh at ${tokens(m.threshold)}` : ''}${m.compacted ? ` · compacted ${m.compacted}×` : ''}`,
    `Cost: ${cost}`,
    `${mode === 'simple' ? 'Machine' : 'Node'}: ${run.node_id ? (names.node ?? run.node_id) : 'not placed yet'}`,
  ];
}

/** `/status` with the node's and account's names looked up (ids when a lookup fails). */
export async function statusLines(
  run: Run | null,
  m: { used: number; window: number | null; threshold: number | null; compacted: number },
  mode: UiMode = 'expert',
): Promise<string[]> {
  if (!run) return statusText(run, m);
  const [node, account] = await Promise.all([
    run.node_id
      ? (api.ops.getNode({ params: { id: run.node_id } }) as Promise<Node>).then((n) => n.name).catch(() => null)
      : null,
    run.account_id
      ? (api.ops.getAccount({ params: { id: run.account_id } }) as Promise<Account>)
          .then((a) => a.name)
          .catch(() => null)
      : null,
  ]);
  return statusText(run, m, { node, account }, mode);
}

export interface SystemLine {
  id: string;
  /** The command as typed (`/status`). */
  command: string;
  body: string[];
  tone: 'info' | 'error';
}

/** Results of slash commands at the end of the chat (task VM-80): small, muted, clearly not the agent's words. */
export function SystemLines({ lines }: { lines: readonly SystemLine[] }) {
  if (lines.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5 px-4 pb-3" aria-live="polite">
      {lines.map((l) => (
        <div
          key={l.id}
          role="status"
          data-testid="system-line"
          className={`min-w-0 rounded-md border border-dashed px-2.5 py-1.5 text-[12px] ${l.tone === 'error' ? 'border-red text-red' : 'border-bd text-tx2'}`}
        >
          <span className="font-mono text-[11px] text-tx3">{`${l.command} · only you see this`}</span>
          {l.body.map((t, i) => (
            <p key={i} className="break-words [overflow-wrap:anywhere]">
              {t}
            </p>
          ))}
        </div>
      ))}
    </div>
  );
}
