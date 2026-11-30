/**
 * Skills UI model (task 148, DESIGN `SkillItem` / `SplitEditor`): kinds, context-cost estimates matching the master's
 * `skillTokens` (≈ 4 characters per token), frontmatter parsing for the live editor and the mode lists.
 */
import type { ProjectSkill, Skill } from '@vibem/shared';

/** Session modes a skill can be enabled for (config `skills.<mode>`). */
export const SKILL_MODES = ['dev', 'test', 'merge', 'controller', 'chat'] as const;
export type SkillMode = (typeof SKILL_MODES)[number];

export const SKILLS_KEY = ['skills'] as const;
export const skillsListKey = (projectId: string | null) => ['skills', 'list', projectId ?? 'global'] as const;

export type SkillKind = 'built-in' | 'custom' | 'override';
export const KIND_TONE = { 'built-in': 'tx3', custom: 'blue', override: 'ac' } as const;

/** A view row: the skill plus what the scope shows (modes, cost). */
export type SkillRow = Skill & Partial<Pick<ProjectSkill, 'modes' | 'tokens_always' | 'tokens_on_use' | 'shadows'>>;

export function skillKind(s: SkillRow): SkillKind {
  if (s.scope === 'builtin') return 'built-in';
  if (s.overrides_builtin || (s.shadows && s.shadows.length > 0)) return 'override';
  return 'custom';
}

export interface Frontmatter {
  name: string;
  description: string;
  /** The markdown after the frontmatter block. */
  body: string;
}

/** `name` and `description` from a SKILL.md frontmatter (simple `key: value` lines, like the master's parser). */
export function frontmatterOf(content: string): Frontmatter | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!m) return null;
  const fields: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (kv) fields[kv[1]!] = kv[2]!.trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return { name: fields.name ?? '', description: fields.description ?? '', body: content.slice(m[0].length) };
}

/** Problems the master would reject, shown before saving (it still validates). */
export function contentProblem(content: string): string | null {
  const fm = frontmatterOf(content);
  if (!fm) return 'SKILL.md must start with a --- frontmatter block (name, description)';
  if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(fm.name)) return 'name: lower-case letters, digits and dashes';
  if (!fm.description) return 'the frontmatter needs a description (what the skill does and when to use it)';
  if (fm.description.length > 1024) return 'the description is longer than 1024 characters';
  return null;
}

/** Tokens always in context (name + description) and when used (the whole SKILL.md), like the master's estimate. */
export function tokensOf(content: string): { always: number; onUse: number } {
  const fm = frontmatterOf(content);
  return {
    always: Math.ceil(((fm?.name.length ?? 0) + (fm?.description.length ?? 0) + 12) / 4),
    onUse: Math.ceil(content.length / 4),
  };
}

/** The starting text of a new skill. */
export const NEW_SKILL = `---
name: my-skill
description: What this skill does and when to use it (one or two sentences; always in the session's context).
---

# My skill

## Steps
- …
`;

/** `names` with `name` added or removed (order kept). */
export function toggledName(names: readonly string[], name: string, on: boolean): string[] {
  const rest = names.filter((n) => n !== name);
  return on ? [...rest, name] : rest;
}

/** The rename a save would make (task VM-104): the frontmatter names another skill than the saved one. */
export function renameOf(content: string, saved: string | undefined): { from: string; to: string } | null {
  const to = frontmatterOf(content)?.name;
  return saved && to && to !== saved ? { from: saved, to } : null;
}
