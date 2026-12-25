/** Project template files and the editor's draft (SPEC §17.14, VM-2843): pure helpers without React. */
import { TEMPLATE_WORKSPACE_FILES, type ProjectTemplate } from '@vibem/shared';
import { ApiError, conflictVersion, errorMessage, plainIssue } from '../../lib/api.js';
import type { FormProblem } from '../../ui/formProblems.js';

export type Bundle = ProjectTemplate['bundle'];
type Milestone = Bundle['milestones'][number];
type TemplateFile = Bundle['files'][number];

/** What a template file holds: the body of `POST /templates`, each part but the bundle optional. */
export interface TemplateSource {
  name?: string;
  title?: string;
  description?: string;
  /** As read: the master checks it and names the field that is wrong. */
  bundle: unknown;
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** Reads a downloaded template, or a bare bundle; throws an Error that says what is wrong with the file. */
export function readTemplateFile(text: string): TemplateSource {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error('This is not a template file: it is not valid JSON.');
  }
  if (!isRecord(doc)) throw new Error('This is not a template file: it must be a JSON object.');
  if (!('bundle' in doc)) return { bundle: doc };
  if (!isRecord(doc.bundle)) throw new Error('bundle: must be an object.');
  for (const key of ['name', 'title', 'description'] as const) {
    if (doc[key] !== undefined && typeof doc[key] !== 'string') throw new Error(`${key}: must be a text.`);
  }
  const { name, title, description, bundle } = doc as {
    name?: string;
    title?: string;
    description?: string;
    bundle: unknown;
  };
  return {
    bundle,
    ...(name !== undefined ? { name } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
  };
}

/** A template as the file {@link readTemplateFile} reads back. */
export function templateFileText(t: Pick<ProjectTemplate, 'name' | 'title' | 'description' | 'bundle'>): string {
  return `${JSON.stringify({ name: t.name, title: t.title, description: t.description, bundle: t.bundle }, null, 2)}\n`;
}

/**
 * A refused write in words, with the whole place of each wrong field: `milestones[2].title: must not be empty`. The
 * common message has only the last part, and a bundle has many titles and paths.
 */
export function templateErrorMessage(err: unknown): string {
  if (conflictVersion(err) !== null)
    return 'This template was changed since you opened it. Save again to replace that change with yours, or cancel and open it again.';
  if (!(err instanceof ApiError) || err.status !== 400 || !Array.isArray(err.details)) return errorMessage(err);
  const lines = (err.details as { path?: unknown; message?: unknown }[]).flatMap((d) => {
    if (typeof d?.path !== 'string' || typeof d.message !== 'string') return [];
    const place = d.path
      .replace(/^body\.?/, '')
      .replace(/^bundle(\.|$)/, '')
      .replace(/\.(\d+)(?=\.|$)/g, (_, i: string) => `[${Number(i) + 1}]`);
    return [place ? `${place}: ${plainIssue(d.message)}` : plainIssue(d.message)];
  });
  if (!lines.length) return errorMessage(err);
  const more = lines.length > 3 ? ` (${lines.length - 3} more)` : '';
  return `${lines.slice(0, 3).join('; ')}${more}.`;
}

/** The editor's rows carry an id of their own: a removed row must not hand its open state and focus to the next. */
export interface Draft {
  title: string;
  description: string;
  files: (TemplateFile & { id: number })[];
  milestones: { id: number; title: string; acceptance: string }[];
  skills: (Bundle['skills'][number] & { id: number })[];
  prompts: (Bundle['prompts'][number] & { id: number })[];
}
export type ListKey = 'files' | 'milestones' | 'skills' | 'prompts';

let lastId = 0;
export const nextId = (): number => ++lastId;

export function draftOf(t: Pick<ProjectTemplate, 'title' | 'description' | 'bundle'>): Draft {
  const b = t.bundle;
  return {
    title: t.title,
    description: t.description,
    files: b.files.map((f) => ({ ...f, id: nextId() })),
    milestones: b.milestones.map((m) => ({ id: nextId(), title: m.title, acceptance: joinCriteria(m.acceptance) })),
    skills: b.skills.map((s) => ({ ...s, id: nextId() })),
    prompts: b.prompts.map((p) => ({ ...p, id: nextId() })),
  };
}

/** One criterion per line; one that has line breaks itself keeps them as indented lines. */
function joinCriteria(list: readonly string[]): string {
  return list.map((a) => a.replace(/\n/g, '\n  ')).join('\n');
}
function splitCriteria(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('  ') && out.length) out[out.length - 1] += `\n${line.slice(2)}`;
    else if (line.trim()) out.push(line.trim());
  }
  return out;
}

const withoutId = <T extends { id: number }>({ id: _id, ...rest }: T): Omit<T, 'id'> => rest;

/** The bundle of a draft; what the editor has no fields for (repos, config, automations) stays as it was. */
export function bundleOf(d: Draft, was: Bundle): Bundle {
  return {
    ...was,
    files: d.files.map(withoutId),
    milestones: d.milestones.map((m): Milestone => ({
      title: m.title.trim(),
      acceptance: splitCriteria(m.acceptance),
    })),
    skills: d.skills.map(withoutId),
    prompts: d.prompts.map(withoutId),
  };
}

/** The body of the PATCH: only what changed; null = nothing did. */
export function changesOf(
  d: Draft,
  t: Pick<ProjectTemplate, 'title' | 'description' | 'bundle'>,
): { title?: string; description?: string; bundle?: Bundle } | null {
  const bundle = bundleOf(d, t.bundle);
  // Compared through a fresh draft, so what reading and joining alone changes is no change.
  const before = bundleOf(draftOf(t), t.bundle);
  const out = {
    ...(d.title.trim() !== t.title ? { title: d.title.trim() } : {}),
    ...(d.description !== t.description ? { description: d.description } : {}),
    ...(JSON.stringify(bundle) !== JSON.stringify(before) ? { bundle } : {}),
  };
  return Object.keys(out).length ? out : null;
}

const PROMPT_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Why a workspace path is refused (the master's `TemplateFile` rule), else null. */
export function pathProblem(path: string): string | null {
  if (!path) return 'A file needs a path.';
  if (path.startsWith('/') || path.split('/').some((s) => s === '' || s === '.' || s === '..' || s === '.git'))
    return `${path}: use a path inside the workspace, without "..", "." or ".git".`;
  return null;
}

/** Problems of a file list; `field` names the row's input. */
export function fileProblems(files: Draft['files']): FormProblem[] {
  const seen = new Set<string>();
  return files.flatMap((f) => {
    const text = pathProblem(f.path) ?? (seen.has(f.path) ? `${f.path} is listed twice.` : null);
    seen.add(f.path);
    return text ? [{ field: `files-${f.id}`, text }] : [];
  });
}

export function draftProblems(d: Draft): FormProblem[] {
  const out: FormProblem[] = [];
  if (!d.title.trim()) out.push({ field: 'title', text: 'A template needs a title.' });
  out.push(...fileProblems(d.files));
  for (const m of d.milestones)
    if (!m.title.trim()) out.push({ field: `milestones-${m.id}`, text: 'A milestone needs a title.' });
  for (const s of d.skills)
    if (!s.content.trim()) out.push({ field: `skills-${s.id}`, text: 'A skill needs its SKILL.md text.' });
  const names = new Set<string>();
  for (const p of d.prompts) {
    if (!PROMPT_NAME.test(p.name))
      out.push({
        field: `prompts-${p.id}`,
        text: `A prompt name has lower-case letters, digits, ".", "_" or "-"${p.name ? `, not “${p.name}”` : ''}.`,
      });
    else if (names.has(p.name)) out.push({ field: `prompts-${p.id}`, text: `The prompt ${p.name} is listed twice.` });
    names.add(p.name);
  }
  return out;
}

/** The master's limit for one file (`TemplateFile.content`). */
export const FILE_MAX_CHARS = 100_000;

/** Where a picked file goes: a workspace file VibeMachine knows by its name (`setup.sh`) to its place, others to the root. */
export function pathForPicked(name: string): string {
  // README.md stays at the root: that one is meant more often than the one in `.vibemachine/`.
  return TEMPLATE_WORKSPACE_FILES.find((p) => p.endsWith(`/${name}`) && name !== 'README.md') ?? name;
}

/** Picked files as template files; the ones that cannot go into a template are named with the reason. */
export async function readPicked(
  picked: readonly Pick<File, 'name' | 'text'>[],
): Promise<{ files: TemplateFile[]; refused: string[] }> {
  const files: TemplateFile[] = [];
  const refused: string[] = [];
  for (const f of picked) {
    const content = await f.text().catch(() => null);
    if (content === null) refused.push(`${f.name} could not be read.`);
    else if (content.includes('\0') || content.includes('\uFFFD')) refused.push(`${f.name} is not a text file.`);
    else if (content.length > FILE_MAX_CHARS)
      refused.push(`${f.name} is too big: at most ${FILE_MAX_CHARS.toLocaleString('en-GB')} characters.`);
    else files.push({ path: pathForPicked(f.name), content });
  }
  return { files, refused };
}

/** Adds picked files; one with the path of a listed file replaces its text. */
export function mergeFiles(list: Draft['files'], picked: readonly TemplateFile[]): Draft['files'] {
  const out = [...list];
  for (const f of picked) {
    const at = out.findIndex((x) => x.path === f.path);
    if (at >= 0) out[at] = { ...out[at]!, content: f.content };
    else out.push({ ...f, id: nextId() });
  }
  return out;
}

/** Why the caller may not change templates; null for the owner, and while that is not known yet. */
export function templateRefusal(scope: string | null | undefined): string | null {
  return scope && scope !== 'owner' ? 'Only the owner can create and change templates.' : null;
}
