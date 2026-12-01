/**
 * Evidence for what the provisioning agent claims (task VM-295). An agent once wrote "pulled <registry>/vibemachine:…"
 * into its plan and report although the registry was empty and no pull ran; the owner decided on it. Two cheap guards:
 *
 * - image references (`host:port/path/name:tag`, `name:tag`) in a plan or report must appear in the output or the
 *   command text of a command that succeeded in this session (or in the probe's inventory); the others are listed
 *   under the text as "not seen in any successful command of this session";
 * - the final report ends with the commands each step actually ran (the session's recorded step scripts), so the
 *   owner reads facts next to the narrative.
 */
import type { ProvisionStep } from '@vibem/shared';

/** Most evidence text kept per session (newest wins). */
export const EVIDENCE_MAX_CHARS = 400_000;

/**
 * Container image references: an optional registry (`host[:port]/`), a path and a `:tag` or `@sha256:` digest. The
 * repository needs a letter (so `10:30` is no image); URLs (`http://…`) do not match because a tag starts with a word
 * character.
 */
const IMAGE_REF =
  /(?<![\w./:-])((?:[a-z0-9][a-z0-9.-]*(?::\d{1,5})?\/)?[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}|@sha256:[0-9a-f]{12,64}))(?![\w/-])/g;

/** Image references named in a text, in order, without duplicates. */
export function imageRefs(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(IMAGE_REF)) {
    const ref = m[1]!.replace(/[.]+$/, '');
    // The repository: everything before the tag/digest (a registry's port stays part of it).
    const repo = ref.replace(/(?::[^:/]*|@sha256:[0-9a-f]+)$/, '');
    // A repository with a letter that is not a plain word:number (times, step ids, ports of a bare host).
    if (!/[a-z]/.test(repo)) continue;
    // `host:3000` is a host and port, not an image.
    if (!ref.includes('/') && /^\d+$/.test(ref.split(':')[1] ?? '')) continue;
    out.add(ref);
  }
  return [...out];
}

/** References of `text` that no evidence shows. */
export function unverifiedRefs(text: string, evidence: string): string[] {
  return imageRefs(text).filter((ref) => !evidence.includes(ref));
}

/** The note added under a plan or report naming unverified references. */
export function unverifiedNote(refs: readonly string[]): string {
  return (
    `\n\n⚠ Not seen in any successful command of this session (checked by VibeMachine): ${refs.join(', ')}. ` +
    'Treat these statements as unverified.'
  );
}

/** The commands each step ran successfully, as recorded by the master (the end of a final report). */
export function commandsSection(steps: readonly ProvisionStep[]): string {
  const lines = steps.map((s) => {
    const scripts = (s.scripts ?? []).map((x) => x.split('\n')[0]!.slice(0, 200));
    const head = `- ${s.id} ${s.title} (${s.status}${s.commands ? `, ${s.commands} command${s.commands === 1 ? '' : 's'}` : ''})`;
    return scripts.length ? `${head}:\n${scripts.map((x) => `    ${x}`).join('\n')}` : head;
  });
  return `\n\n## What ran (recorded by VibeMachine)\n${lines.join('\n') || '- no step ran'}`;
}
