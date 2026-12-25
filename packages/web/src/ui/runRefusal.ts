/**
 * A run start refusal in plain words with its fix (VM-1850, onboarding audit VM-1749): the placement message
 * (`no node can take the run: pi: no usable claude account (no claude account for dev runs)`) names config and node
 * internals; the owner reads what is wrong and where to fix it. Unknown messages give null: the caller shows the raw
 * message as before.
 */
import type { UiMode } from '@vibem/shared';
import { fullTime } from './format.js';
import { plainTerm } from './simple.js';

export interface PlainRefusal {
  /** One or two plain sentences: what is wrong and what to do. */
  text: string;
  /** Where the fix is: a page and its button label. */
  fix: { href: string; label: string } | null;
}

const ACCOUNTS = { href: '/integrations/ai', label: 'Open Accounts' };

/** The Nodes page as a fix; simple mode calls it Machines, as the dashboard does. */
export const nodesFix = (mode: UiMode) => ({
  href: '/nodes',
  label: mode === 'simple' ? 'Open Machines' : 'Open Nodes',
});

/** The name of the Add node dialog and of the buttons that open it; simple mode: Add machine (VM-3046). */
export const addNodeLabel = (mode: UiMode) => `Add ${plainTerm('node', mode)}`;

/** The label of a link to one node's page; simple mode: Open machine. */
export const openNodeLabel = (mode: UiMode) => `Open ${plainTerm('node', mode)}`;

const PROVIDER: Record<string, string> = { claude: 'Claude', codex: 'Codex' };
const providerName = (p: string) => PROVIDER[p] ?? p;
const other = (p: string) => (p === 'claude' ? 'Codex' : p === 'codex' ? 'Claude' : 'another provider');

/** The per-node parts of a placement refusal: `[node, why]`. */
function parts(message: string): [string, string][] {
  const body = message.replace(/^no node can take the run:\s*/, '');
  return body
    .split('; ')
    .map((part): [string, string] => {
      const at = part.indexOf(': ');
      return at > 0 ? [part.slice(0, at), part.slice(at + 2)] : ['', part];
    })
    .filter(([, why]) => why.length > 0);
}

/** `no usable <p> account (<why>)` of one node's refusal, else null. */
function accountWhy(why: string): { provider: string; detail: string } | null {
  const m = /no usable (\w+) account \((.*)\)\s*$/.exec(why);
  return m ? { provider: m[1]!, detail: m[2]! } : null;
}

/** The word node in a reason, not in a name such as `node-1` or a key. */
const NODE_WORD = /(?<![\w.-])node(s?)(?![\w-])/g;
/** The mode of `dev run(s)`, not in a key such as `limits.accounts.dev`. */
const RUN_MODE = /(?<![\w.-])(dev|test|merge)(?= runs?\b)/g;

/**
 * The master's reason in the words of `mode` (VM-3031): simple mode says machine, Build, Check and Merge in; names and
 * keys stay. Expert mode: unchanged.
 */
export function reasonWords(reason: string, mode: UiMode): string {
  if (mode !== 'simple') return reason;
  return reason.replace(NODE_WORD, 'machine$1').replace(RUN_MODE, (m) => plainTerm(m, mode));
}

/**
 * A start refusal as shown in `mode` (VM-2977): simple mode says machine and offline ("No machine can take the run:
 * pi is offline."), node names stay. Expert mode and any other message: unchanged.
 */
export function refusalText(message: string, mode: UiMode): string {
  if (mode !== 'simple') return message;
  if (/^no nodes have joined this master\.?$/i.test(message)) return 'No machine has joined yet.';
  const prefix = /^no node can take the run:\s*/i.exec(message);
  if (!prefix) return message;
  const all = parts(message.slice(prefix[0].length).replace(/\.$/, ''));
  if (all.length === 0) return message;
  const offline = (why: string) => /^(unreachable|not connected)/.test(why);
  const why = all.every(([name, w]) => name && offline(w))
    ? `${new Intl.ListFormat('en-GB').format(all.map(([name]) => name))} ${all.length === 1 ? 'is' : 'are'} offline`
    : all.map(([name, w]) => `${name ? `${name}: ` : ''}${offline(w) ? 'offline' : reasonWords(w, mode)}`).join('; ');
  return `No machine can take the run: ${why}.`;
}

/** The scheduler's raw reason why runs cannot start, in the words of `mode` (a placement refusal or any other reason). */
export function cannotStartText(reason: string, mode: UiMode): string {
  return reasonWords(refusalText(reason, mode), mode);
}

/** `mode`: simple mode's words for node and the run modes (VM-3031). */
export function plainRefusal(message: string | null | undefined, mode: UiMode = 'expert'): PlainRefusal | null {
  if (!message) return null;
  const node = plainTerm('node', mode);
  if (/no nodes have joined this master/.test(message)) {
    return { text: `No machine has joined yet: add a ${node} so runs have somewhere to run.`, fix: nodesFix(mode) };
  }
  if (!/^no node can take the run:/.test(message)) return null;
  const all = parts(message);
  if (all.length === 0) return null;
  if (all.every(([, why]) => /^not connected/.test(why))) {
    const names = all.map(([n]) => n).join(', ');
    return {
      text: `No ${node} is connected (${names}): start the ${node} or check it on the ${mode === 'simple' ? 'Machines' : 'Nodes'} page.`,
      fix: nodesFix(mode),
    };
  }
  // Nodes without Docker and a run that needs containers (VM-2705).
  if (all.every(([, why]) => /^has no Docker \(/.test(why))) {
    const names = all.map(([n]) => n).join(', ');
    return {
      text: `This run needs Docker, and ${names} ${all.length === 1 ? 'has' : 'have'} none. Install Docker there, or set the project's runtime for these runs to host.`,
      fix: nodesFix(mode),
    };
  }
  // The account reasons are the same on every node in most cases: the first one decides the sentence.
  const acc = all.map(([name, why]) => ({ name, a: accountWhy(why) })).find((x) => x.a !== null);
  if (!acc?.a) return null;
  const { provider, detail } = acc.a;
  const P = providerName(provider);
  const none = /^no \w+ account for (\w+) runs( \(the others are reserved for other modes\))?$/.exec(detail);
  if (none) {
    const runs = `${plainTerm(none[1]!, mode)} runs`;
    if (none[2]) {
      return {
        text: `Every ${P} account is reserved for other kinds of runs, so ${runs} have none. Allow one for ${runs}, or add another account.`,
        fix: ACCOUNTS,
      };
    }
    return {
      text: `No AI account can take ${runs} yet. Add a Claude or Codex account (a subscription sign-in or an API key); runs use whichever provider has one.`,
      fix: ACCOUNTS,
    };
  }
  // The why lists the accounts' states (`a limited until …, b disabled`), maybe after the mode's list.
  const states = detail.replace(/^.*?\((?:limits\.accounts\.\w+|the run profile|the design variant)\):\s*/, '');
  const first = states.split(', ')[0] ?? '';
  const name = first.split(' ')[0] ?? '';
  if (/ disabled$/.test(first)) {
    return { text: `The ${P} account ${name} is switched off. Switch it on, or add another account.`, fix: ACCOUNTS };
  }
  if (/ invalid$/.test(first)) {
    return { text: `The ${P} account ${name} needs a new sign-in: its login no longer works.`, fix: ACCOUNTS };
  }
  const limited = / (?:limited|at its limit) until (\S+)/.exec(first);
  if (limited) {
    return {
      text: `The ${P} account ${name} reached its usage limit until ${fullTime(limited[1])}. Runs start again then, or add a ${other(provider)} account to keep working.`,
      fix: ACCOUNTS,
    };
  }
  if (/not usable on this node or project$/.test(first)) {
    return {
      text: `The ${P} account ${name} is not signed in on ${acc.name || `this ${node}`} or not allowed for this project. Sign it in on that ${node}, or allow the project.`,
      fix: ACCOUNTS,
    };
  }
  return null;
}
