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
import type { UiMode } from '@vibem/shared';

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

export type PlainTerm = keyof typeof PLAIN_TERMS;

/** The word to show for `term` in `mode`: the plain word in simple mode, `term` itself in expert mode. */
export function plainTerm(term: PlainTerm, mode: UiMode): string;
/** A word that may not be in the glossary (a mode or status from the API): unknown words stay as they are. */
export function plainTerm(term: string, mode: UiMode): string;
export function plainTerm(term: string, mode: UiMode): string {
  if (mode !== 'simple') return term;
  return Object.hasOwn(PLAIN_TERMS, term) ? PLAIN_TERMS[term as PlainTerm] : term;
}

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
