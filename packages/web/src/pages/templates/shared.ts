/** What the template list and its dialogs share (VM-776, VM-2843). */
import { ApiError } from '../../lib/api.js';
import { templateErrorMessage } from './model.js';

export const TEMPLATES_KEY = ['templates', 'list'] as const;
/** The master's rule for template names (`TemplateName` in shared). */
export const TEMPLATE_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;

/** Save errors in the dialog's words: an existing custom name points at the Replace box, not the API field. */
export function saveErrorMessage(err: unknown, name: string): string {
  if (
    err instanceof ApiError &&
    err.status === 409 &&
    (err.details as { reason?: string } | undefined)?.reason === 'exists'
  )
    return `A custom template named ${name} already exists. Tick "Replace" to overwrite it, or choose another name.`;
  return templateErrorMessage(err);
}

/** The `name:` of a SKILL.md front matter, if any. */
export function skillName(content: string): string | null {
  const m = /^---\s*\n([\s\S]*?)\n---/.exec(content);
  const name = m?.[1] ? /^name:\s*(.+)$/m.exec(m[1])?.[1] : undefined;
  return name ? name.trim().replace(/^["']|["']$/g, '') : null;
}
