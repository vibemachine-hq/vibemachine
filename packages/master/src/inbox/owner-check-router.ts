/**
 * Owner checks the controller does (task VM-1761, SPEC §17.53). Since VM-3124 a check says itself which steps need a
 * person; a card with such steps is the owner's. Only one made of steps a run could not do is classified here: with `inbox.owner_checks: controller_first` (default)
 * it (`owner_task`, `vibem task wait-owner --run-cannot`) is classified from its text. One that needs something
 * only the owner has — their device, a browser login, their credentials, real hardware or their own eyes — stays with
 * the owner. The others are marked `handled_by` the controller when they are created (so they push nothing and are not
 * in "Needs you") and sent to the project's controller (the global controller for a project in the trash), which runs
 * the check and answers Done/Failed with evidence; the owner then gets a notice. A controller that cannot do it says
 * `needs the owner: …` in the thread (or a session cannot be started, or nobody answered within
 * {@link HAND_BACK_AFTER_MS}): the check goes back to the owner as a normal owner check.
 */
import type { InboxItem, OwnerCheckRoute } from '@vibem/shared';

/** The controller actor of a project's owner checks (`actorOf`: `controller:<project id>`). */
export function projectController(projectId: string): string {
  return `controller:${projectId}`;
}

/** A controller's thread message that hands an owner check back to the owner (the skill `owner-checks` says it). */
export const NEEDS_OWNER_PREFIX = /^\s*needs the owner\b/i;

/** How long the controller has for a check before it goes back to the owner (24 h). */
export const HAND_BACK_AFTER_MS = 24 * 3_600_000;

/** Thread note of a check sent to the controller. */
export function routedNote(reason: string): string {
  return `Sent to the Controller (inbox.owner_checks: controller_first): ${reason}. It runs the check and answers with evidence; you get a notice.`;
}

export interface OwnerCheckClass {
  who: 'owner' | 'controller';
  /** Why, for the thread note: what in the text needs the owner, or that nothing does. */
  reason: string;
}

/** What only the owner has, with the words that give it away (checked in this order). */
const OWNER_NEEDS: { what: string; re: RegExp }[] = [
  {
    what: "the owner's device",
    re: /\b(phones?|smartphones?|iphone|ipad|android|tablets?|mobile devices?|your (own )?(device|laptop|desktop|computer|mac|pc)|home screen|install(ing)? the pwa|pwa install|push notifications? (on|to) (your|the owner'?s?)|receive (a|the) push)\b/i,
  },
  {
    what: 'a browser login',
    re: /\b(oauth|2fa|two[- ]factor|passkeys?|webauthn|captcha|your (own )?browser|(log|sign)[- ]?(in|on) (to|with|into) (your|the owner'?s?)|(log|sign)[- ]?in (in|from) (a|your) browser|browser (login|sign[- ]?in))\b/i,
  },
  {
    what: "the owner's credentials",
    re: /\b((your|owner'?s?|personal|real|production|prod) (credentials?|tokens?|passwords?|api keys?|accounts?|subscriptions?|secrets?|ssh keys?)|owner[- ]only credentials?|credentials only the owner)\b/i,
  },
  {
    what: 'real hardware',
    re: /\b(real hardware|physical|hardware|raspberry ?pi|real pi|(the|a|on) pi( ?[345])?\b|pi ?5|usb|gpus?|bare[- ]metal|steam ?deck|arm board|sd card|keyboard|speakers?|camera|microphone|printer)\b/i,
  },
  {
    what: "the owner's own eyes",
    re: /\b(your (own )?eyes|the owner'?s eyes|by eye|looks? (good|right|fine) to you|your (taste|judge?ment|opinion)|you like it)\b/i,
  },
  {
    what: "the owner's mail or chat",
    re: /\b(your (e-?mail|inbox|mailbox|telegram|slack|discord|matrix)|arrives? (in|on) your)\b/i,
  },
];

/**
 * The parts of an owner check that say what it needs: the title, the steps and the evidence's "left for the owner" and
 * "why not" lines. Left out: what the run already verified and dropped criteria (they name what the run lacked, which
 * is not a need of the check).
 */
export function ownerCheckText(item: Pick<InboxItem, 'title' | 'context'>): string {
  const sections = item.context.split(/^(?=## )/m);
  const kept: string[] = [item.title];
  for (const s of sections) {
    if (/^## (Steps for the owner|Why a run could not do it)/.test(s)) kept.push(s.replace(/^## .*\s*/, ''));
    else if (/^## Evidence/.test(s)) {
      for (const line of s.split('\n')) {
        const m = /^- (Left for the owner|Why not): (.*)$/.exec(line);
        if (m) kept.push(m[2]!);
      }
    } else if (!/^## /.test(s) && sections.length === 1) kept.push(s);
  }
  return kept.join('\n');
}

/** Who does an owner check: the owner when its text needs something only the owner has, else the controller. */
export function classifyOwnerCheck(item: Pick<InboxItem, 'title' | 'context'>): OwnerCheckClass {
  const text = ownerCheckText(item);
  for (const need of OWNER_NEEDS) {
    const m = need.re.exec(text);
    if (m) return { who: 'owner', reason: `needs ${need.what} ("${m[0].trim()}")` };
  }
  return {
    who: 'controller',
    reason: 'it needs no owner device, browser login, credentials or hardware',
  };
}

/** Whether a new owner check goes to the controller under the project's `inbox.owner_checks`. */
export function routeOwnerCheck(
  route: OwnerCheckRoute,
  item: Pick<InboxItem, 'title' | 'context'>,
): OwnerCheckClass | null {
  if (route !== 'controller_first') return null;
  return classifyOwnerCheck(item);
}

/**
 * The message the controller gets for an owner check it does (task VM-1761): the check, its task and run, and how to
 * answer — through the skill `owner-checks` — or hand it back.
 */
export function controllerCheckMessage(
  item: InboxItem,
  facts: {
    project: string | null;
    tasks: { key: string; title: string; status: string }[];
    run: { id: string; branches: Record<string, string> } | null;
  },
): string {
  const lines = [
    `Owner check for you: ${item.id} — "${item.title}". This project lets the Controller do owner checks that need ` +
      'nothing only the owner has (inbox.owner_checks: controller_first). Run it yourself (fixtures, Docker, a test ' +
      'machine, CI logs, the API) and answer it with evidence. Open the skill `owner-checks` first and follow it.',
    '',
  ];
  if (facts.project) lines.push(`Project: ${facts.project}`);
  for (const t of facts.tasks) lines.push(`Task: ${t.key} ${t.title} (${t.status})`);
  if (facts.run) {
    lines.push(`Run: ${facts.run.id}`);
    const branches = Object.entries(facts.run.branches);
    if (branches.length) lines.push(`Run branches: ${branches.map(([repo, b]) => `${repo} → ${b}`).join(', ')}`);
  }
  if (item.context.trim()) lines.push('', 'The check:', item.context.trim());
  lines.push(
    '',
    'Then answer it — only for what you actually ran:',
    `- passed: \`vibem inbox answer ${item.id} done -m "<evidence: commands, key output, what was not checked>"\``,
    `- failed: \`vibem inbox answer ${item.id} failed -m "<evidence, the bug task you filed>"\``,
    `- you cannot do it (it needs the owner's device, login, credentials or hardware, or host access you lack): ` +
      `\`vibem inbox say ${item.id} "needs the owner: <why>"\` — it goes back to the owner.`,
  );
  return lines.join('\n');
}
