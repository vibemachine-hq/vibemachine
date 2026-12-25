/**
 * Simple mode kit (VM-2197, research VM-2180 option 3): the primitives every simple-mode page task uses to hide, fold
 * and reword, so expert mode stays unchanged by construction and the plain words are chosen once.
 *
 * - `<ExpertOnly>`: renders nothing in simple mode, its children as they are in expert mode.
 * - `<OnDemand label>`: a closed fold (native `<details>`, keyboard accessible) in simple mode; in expert mode the
 *   children as they are, with no wrapper element.
 * - `plainTerm(term, mode)` / `usePlain()`: the one glossary of internal words and their simple-mode words. Expert mode
 *   returns the word unchanged. (`Glossary.tsx` explains terms in hints; this map only rewords them.)
 *
 * The mode comes from {@link UiModeProvider}, which the shell sets from the owner's preference (`useUiMode`). Outside a
 * provider (pages before the shell, component tests that do not ask for a mode) everything is expert, so a component
 * that adopts the kit renders the same as before there.
 */
import { createContext, useCallback, useContext, type ReactNode } from 'react';
import type { RunAccessStep, SettingControl, SettingMeta, UiMode } from '@vibem/shared';
import { errorMessage } from '../lib/api.js';

const UiModeContext = createContext<UiMode | null>(null);

/** Sets the interface mode for the kit below it (the shell; tests through `renderBothModes`). */
export function UiModeProvider({ mode, children }: { mode: UiMode; children: ReactNode }) {
  return <UiModeContext.Provider value={mode}>{children}</UiModeContext.Provider>;
}

/** The mode the kit renders in: the provider's, else expert. */
export function useKitMode(): UiMode {
  return useContext(UiModeContext) ?? 'expert';
}

/**
 * Internal word (as expert mode shows it today) → its simple-mode word. Fixed here once so pages do not each invent
 * their own (VM-2180 page tables). Run modes: dev → Build, test → Check, merge → Merge in; controller and chat keep the
 * names of their navigation entries (Controller, Chat).
 */
export const PLAIN_TERMS = {
  // Run modes (ModePill, filters, sidebar marks).
  dev: 'Build',
  test: 'Check',
  merge: 'Merge in',
  controller: 'Controller',
  ctrl: 'Controller',
  chat: 'Chat',
  design: 'Design',
  research: 'Research',
  // Work process.
  cycle: 'work round',
  phase: 'stage',
  gate: 'checks',
  'pre-merge gate': 'checks before merging',
  effort: 'thinking depth',
  // A task's parts and the items about it (VM-2511).
  Acceptance: 'Done when',
  Assumptions: "Agent's decisions",
  // Where runs work: a machine, never a computer or a node.
  node: 'machine',
  'node offline': 'machine offline',
  // Session and item states.
  sleeping: 'idle',
  stopped: 'ended',
  review: 'waiting for review',
  // The option that applies when nobody answers; the asker's pick is 'Recommended' in both modes (VM-2759).
  default: 'if no answer',
  // Session actions.
  'Fresh context': 'Start over from a summary',
  Sleep: 'Let it rest',
} as const satisfies Record<string, string>;

/** Simple mode's words for what happens at a usage limit (`limits.on_limit`): Settings and AI accounts (VM-2205). */
export const PLAIN_ON_LIMIT = {
  wait: 'Wait for the reset',
  fallback: 'Use the other provider',
  ask: 'Ask me',
} as const;

/** Simple mode's names of a setting's choices, by setting key; other settings keep the names of the settings catalog. */
export const PLAIN_CHOICES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'limits.on_limit': PLAIN_ON_LIMIT,
};

/** A setting's texts in simple mode; what is left out keeps the text of the settings catalog. */
export interface PlainSettingText {
  label?: string;
  description?: string;
  /** The line under each choice, by option. */
  hints?: Readonly<Record<string, string>>;
}

/**
 * Simple mode's texts of the settings it shows whose catalog texts name run modes or nodes (VM-2975), by setting key.
 * Expert mode and the generated config reference keep the catalog's. A setting made Basic later belongs here when its
 * texts use those words (`simple.test.tsx` fails otherwise).
 */
export const PLAIN_SETTINGS: Readonly<Record<string, PlainSettingText>> = {
  'workflow.mode': {
    description:
      'Direct = Build, Merge in and Check take turns: one Build run (or one per open lane) until no ready task is left, then the Merge in runs, then the Check runs, then Build again. Parallel = everything at once: Build runs up to the maximum, with Merge in and Check runs beside them as soon as work is ready for them. Parallel goes faster but causes more merging work and spends limits faster.',
    hints: {
      direct: 'Build, Merge in and Check take turns: one Build run (or one per lane), then Merge in, then Check.',
      parallel: 'Everything at once: Build runs up to the maximum, Merge in and Check runs beside them.',
    },
  },
  // Not Basic: named in Recent changes.
  'workflow.max_dev_runs': { label: 'Max Build runs' },
  'workflow.max_merge_test_runs': { label: 'Max Merge in and Check runs' },
  'verification.level': {
    description:
      'How strictly work is checked. Quick = Build runs check only what the task touched, without a browser, and Check runs verify only the tasks waiting for them. Standard = Build runs also run the tests covering what they touched and look at changed pages in a browser, and Check runs also run all tests. Thorough = Build runs also run all quality checks before each task goes to review.',
    hints: {
      quick: 'Only what the task touched; Check runs verify the tasks waiting for them.',
      standard: 'Also the covering tests and browser checks; Check runs run all tests.',
      thorough: 'Also all quality checks before each review.',
    },
  },
  'notifications.urgent_bypass_quiet': {
    description:
      'On = urgent inbox items, urgent system health items, invalid logins and offline machines notify you even during quiet hours.',
  },
  'notifications.digest_inbox': {
    description:
      'On = the morning digest is also an inbox item: tasks done and merged, failed runs, merges, milestones, what waits for you, account limits, machines and spend since the previous digest. Built without any provider usage; none when nothing happened. Off = only the notification.',
  },
  'notifications.watchdog.enabled': {
    label: 'Alert from machines when the master is down',
    description:
      'Your machines keep the enabled channels (ntfy, Telegram, web push) and notify you themselves when they cannot reach the master; the outage becomes a system health item once it is back. Credentials only go to machines connected over TLS or to the master’s own machine.',
  },
  'notifications.watchdog.after_minutes': {
    description: 'How long a machine must fail to reach the master before it alerts you.',
  },
};

/** Simple mode's lines of the run access steps whose own line says node (VM-2975). */
export const PLAIN_ACCESS_LINES: Readonly<Partial<Record<RunAccessStep, string>>> = {
  container: 'Each run works in its own container with its repos and caches; nothing else on the machine is reachable.',
  host: 'Runs execute directly on the machine as a systemd unit of the run user: weaker isolation, no egress allowlist.',
};

/** A run mode of the catalog's texts and its plain word; `dev` also begins sentences. */
const plainMode = (word: string) => plainTerm(word.toLowerCase(), 'simple');

/**
 * A catalog text in simple mode's words (VM-3035): run modes and nodes by their plain names. For the many settings
 * simple mode shows only when searched for or opened by a link; those it always shows have texts of their own in
 * {@link PLAIN_SETTINGS}. Config keys (`guards.run.dev.api_calls`), tests, merges, `dev server` and Node.js stay.
 */
export function plainCatalogText(text: string): string {
  return plainNodes(
    text
      .replace(/\b(dev), (test) or (merge)(?= runs?\b)/gi, (_, a: string, b: string, c: string) => {
        return `${plainMode(a)}, ${plainMode(b)} or ${plainMode(c)}`;
      })
      .replace(/\b(merge) and (test)(?= (?:runs|phases)\b)/gi, (_, a: string, b: string) => {
        return `${plainMode(a)} and ${plainMode(b)}`;
      })
      // "The nightly full test run" is a run of the tests, not of this mode; "Test run" is a field of the task form.
      .replace(
        /(?<![\w./-]|\bfull )(test|merge)(?= (?:runs?|sessions?|pass(?:es)?|verification)\b)(?! run in its form)/gi,
        plainMode,
      )
      .replace(/(?<=\()(test|merge)(?=[,)])/g, plainMode)
      .replace(/(?<![\w./-])dev(?![\w/-]|\.\w| server)/gi, plainMode),
  );
}

/** Where node means the VibeMachine service on the machine, not the machine: `start the machine` would mislead. */
const PLAIN_SERVICE: readonly (readonly [RegExp, string])[] = [
  [/(?<![\w./+-]|\bvibem )node (?=(?:service|container)\b)/gi, 'VibeMachine '],
  [/\b((?:re)?start) the node\b(?! agent|['’-])(?: on the machine\b)?/gi, '$1 VibeMachine on the machine'],
  [/\bthe node (?=stops and exits\b)/gi, 'VibeMachine '],
];

/**
 * Nodes as machines; Node.js, names (`node-1`, `my-node`), images (`node:22`), the role `master+node` and commands
 * (`vibem node gc`) stay.
 */
function plainNodes(text: string): string {
  return PLAIN_SERVICE.reduce((t, [from, to]) => t.replace(from, to), text).replace(
    /(?<![\w./+]|\bvibem |(?<!\b(?:per|every))-)(n)ode(s?)(?![\w/-]|[.:]\w| and browsers)/gi,
    (_, n: string, s: string) => `${n === 'N' ? 'M' : 'm'}achine${s}`,
  );
}

/**
 * `errorMessage` in the mode's words (VM-3067): the master's refusals say node ("the node is not connected"). Only
 * that word: a message may quote names, and a machine can be called `dev`.
 */
export function plainErrorText(err: unknown, mode: UiMode): string {
  const text = errorMessage(err);
  return mode === 'simple' ? plainNodes(text) : text;
}

/** {@link plainErrorText} bound to the current mode: `const errorText = useErrorText(); errorText(q.error)`. */
export function useErrorText(): (err: unknown) => string {
  const mode = useKitMode();
  return useCallback((err: unknown) => plainErrorText(err, mode), [mode]);
}

/**
 * Only nodes as machines, the rest as it is (VM-3070): for texts with names, image tags or versions, where
 * {@link useCatalogText} would also reword a `dev` that is a name (`vibemachine:dev`).
 */
export function useNodeText(): (text: string) => string {
  return useKitMode() === 'simple' ? plainNodes : sameText;
}

/** The names and lines of a setting's choices in simple mode's words (`backups.parts`: Node settings). */
function plainChoiceTexts(control: SettingControl): SettingControl {
  const words = (texts: Readonly<Record<string, string>>) =>
    Object.fromEntries(Object.entries(texts).map(([k, v]) => [k, plainCatalogText(v)] as const));
  if (control.kind !== 'select' && control.kind !== 'chips') return control;
  const labels = control.labels && { labels: words(control.labels) };
  return control.kind === 'select'
    ? { ...control, ...labels, ...(control.hints && { hints: words(control.hints) }) }
    : { ...control, ...labels, ...(control.descriptions && { descriptions: words(control.descriptions) }) };
}

/** A setting's metadata with the texts to show in `mode`: the plain ones in simple mode, `meta` itself in expert mode. */
export function plainSetting(path: string, meta: SettingMeta, mode: UiMode): SettingMeta {
  if (mode !== 'simple') return meta;
  const own: PlainSettingText = Object.hasOwn(PLAIN_SETTINGS, path) ? (PLAIN_SETTINGS[path] ?? {}) : {};
  const control = plainChoiceTexts(meta.control);
  return {
    ...meta,
    label: own.label ?? plainCatalogText(meta.label),
    description: own.description ?? plainCatalogText(meta.description),
    control: own.hints && control.kind === 'select' ? { ...control, hints: own.hints } : control,
    ...(meta.nullLabel === undefined ? {} : { nullLabel: plainCatalogText(meta.nullLabel) }),
  };
}

export type PlainTerm = keyof typeof PLAIN_TERMS;

/** The word to show for `term` in `mode`: the plain word in simple mode, `term` itself in expert mode. */
export function plainTerm(term: PlainTerm, mode: UiMode): string;
/** A word that may not be in the glossary (a mode or status from the API): unknown words stay as they are. */
export function plainTerm(term: string, mode: UiMode): string;
export function plainTerm(term: string, mode: UiMode): string {
  if (mode !== 'simple') return term;
  return Object.hasOwn(PLAIN_TERMS, term) ? PLAIN_TERMS[term as PlainTerm] : term;
}

/** {@link plainCatalogText} in simple mode, the text itself in expert mode. */
export function useCatalogText(): (text: string) => string {
  return useKitMode() === 'simple' ? plainCatalogText : sameText;
}
const sameText = (text: string) => text;

/** `plainTerm` bound to the current mode: `const plain = usePlain(); plain('dev')`. */
export function usePlain(): (term: string) => string {
  const mode = useKitMode();
  return useCallback((term: string) => plainTerm(term, mode), [mode]);
}

/** Its children in expert mode; nothing in simple mode. */
export function ExpertOnly({ children }: { children: ReactNode }) {
  return useKitMode() === 'simple' ? null : <>{children}</>;
}

/**
 * Details a non-expert asks for now and then (cost, node · account, history, rare actions): in simple mode a fold that
 * starts closed, in expert mode the children as they are (no wrapper, so layouts and tests stay the same). `always`
 * folds in expert mode too (VM-2759: help that is the same under every item).
 */
export function OnDemand({
  label,
  children,
  className = '',
  open = false,
  always = false,
}: {
  /** The fold's summary ("Details", "Cost"). */
  label: ReactNode;
  children: ReactNode;
  className?: string;
  /** Start open (VM-2206: the fold holds something in use, e.g. a value set at this layer). */
  open?: boolean;
  always?: boolean;
}) {
  if (useKitMode() !== 'simple' && !always) return <>{children}</>;
  return (
    <details data-on-demand open={open} className={`group min-w-0 ${className}`}>
      <summary className="inline-flex min-h-11 cursor-pointer select-none items-center gap-1 rounded text-sm text-tx2 hover:text-tx focus-visible:outline-2 focus-visible:outline-ac md:min-h-0 md:py-1">
        <span aria-hidden className="inline-block transition-transform group-open:rotate-90">
          ›
        </span>
        {label}
      </summary>
      <div className="mt-2 min-w-0">{children}</div>
    </details>
  );
}
