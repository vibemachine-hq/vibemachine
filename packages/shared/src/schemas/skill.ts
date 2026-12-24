/**
 * Skills (SPEC §13.2, task 145): Claude Code `SKILL.md` files (frontmatter `name` + `description`, markdown body) with
 * optional extra files, built into VibeMachine or custom (global or per project), versioned like other entities. A
 * custom skill with the name of a built-in overrides it in its scope (project > global > built-in). Config
 * `skills.<mode>` enables skills per session mode; the node delivers them to the provider CLI at run start.
 */
import { z } from 'zod';
import { Timestamp, Ulid, Version } from './common.js';
import { named } from './registry.js';

/** Claude Code skill names: lower-case letters, digits and hyphens, at most 64 characters. */
export const SKILL_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const SkillName = z.string().regex(SKILL_NAME, 'expected a skill name such as ui-testing (a-z, 0-9, -)');

/** Limits: SKILL.md up to 64 KB, at most 20 extra files of up to 64 KB each, 256 KB per skill in total. */
export const SKILL_MAX_BYTES = 64 * 1024;
export const SKILL_MAX_FILES = 20;
export const SKILL_MAX_TOTAL_BYTES = 256 * 1024;

/** A relative path inside the skill directory (`scripts/check.sh`, `reference.md`); not `SKILL.md` itself. */
const SkillFilePath = z
  .string()
  .min(1)
  .max(200)
  .regex(/^(?!\/)(?!.*(^|\/)\.\.?(\/|$))[A-Za-z0-9._\-/]+$/, 'expected a relative path such as scripts/check.sh')
  .refine((p) => p !== 'SKILL.md' && !p.endsWith('/'), 'SKILL.md is the content, not an extra file');

export const SkillFiles = z
  .record(SkillFilePath, z.string().max(SKILL_MAX_BYTES))
  .refine((f) => Object.keys(f).length <= SKILL_MAX_FILES, `at most ${SKILL_MAX_FILES} files`);
export type SkillFiles = z.infer<typeof SkillFiles>;

export const SKILL_SCOPES = ['builtin', 'global', 'project'] as const;
export const SkillScope = named('SkillScope', z.enum(SKILL_SCOPES));
export type SkillScope = z.infer<typeof SkillScope>;

export const Skill = named(
  'Skill',
  z.object({
    /** ULID; built-ins: `builtin:<name>`. */
    id: z.string(),
    version: Version,
    name: SkillName,
    scope: SkillScope,
    project_id: Ulid.nullable(),
    /** From the SKILL.md frontmatter: what the skill does and when to use it (always in the session's context). */
    description: z.string(),
    /** The whole SKILL.md (frontmatter + body). */
    content: z.string(),
    files: SkillFiles,
    /** Custom skill named like a built-in: it replaces the built-in in its scope. */
    overrides_builtin: z.boolean(),
    /** 16 hex of sha256 over content and files (run stamps `skills[]` = `name@hash`). */
    hash: z.string(),
    created_at: Timestamp,
    updated_at: Timestamp,
  }),
);
export type Skill = z.infer<typeof Skill>;

export const SkillCreate = named(
  'SkillCreate',
  z.object({
    /** Project slug or id; omitted = a global skill. */
    project: z.string().min(1).optional(),
    /** SKILL.md with frontmatter `name` (= the skill name) and `description`. */
    content: z.string().min(1).max(SKILL_MAX_BYTES),
    files: SkillFiles.optional(),
  }),
);
export type SkillCreate = z.infer<typeof SkillCreate>;

export const SkillPatch = named(
  'SkillPatch',
  z.object({
    /**
     * The new SKILL.md. A different frontmatter name renames the skill (task VM-104), like `name`.
     */
    content: z.string().min(1).max(SKILL_MAX_BYTES).optional(),
    /**
     * Renames the skill (task VM-104): the frontmatter `name:` line is rewritten, the `skills.<mode>` config lists that
     * use it follow, and `skill.renamed {id, from, name}` is recorded. 409 when the scope already has a skill of that name.
     */
    name: SkillName.optional(),
    /** Replaces all extra files. */
    files: SkillFiles.optional(),
  }),
);
export type SkillPatch = z.infer<typeof SkillPatch>;

/** A skill as a project sees it: the winner of its name, the modes it is enabled for and its context cost. */
export const ProjectSkill = named(
  'ProjectSkill',
  Skill.extend({
    /** Session modes whose `skills.<mode>` lists it. */
    modes: z.array(z.string()),
    /** Estimated tokens always in context (name + description). */
    tokens_always: z.int(),
    /** Estimated tokens when the skill is used (the SKILL.md body). */
    tokens_on_use: z.int(),
    /** Scopes it hides (a project override of a global skill or a built-in). */
    shadows: z.array(SkillScope),
  }),
);
export type ProjectSkill = z.infer<typeof ProjectSkill>;

/** A skill handed to a node at run start (`run.start` `skills`, protocol 18): written into the session. */
export const RunSkill = z.object({
  name: SkillName,
  content: z.string().max(SKILL_MAX_BYTES),
  files: z.record(z.string().max(200), z.string().max(SKILL_MAX_BYTES)),
});
export type RunSkill = z.infer<typeof RunSkill>;

export interface SkillFrontmatter {
  name: string;
  description: string;
}

/**
 * Reads `name` and `description` from a SKILL.md's YAML frontmatter (simple `key: value` lines, values optionally
 * quoted, `>`/`|` blocks folded into one line). Returns an error message instead when either is missing.
 */
export function parseSkillFrontmatter(content: string): SkillFrontmatter | { error: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!m) return { error: 'SKILL.md must start with a --- frontmatter block (name, description)' };
  const fields: Record<string, string> = {};
  const lines = m[1]!.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(lines[i]!);
    if (!kv) continue;
    let value = kv[2]!.trim();
    if (value === '>' || value === '|' || value === '>-' || value === '|-') {
      const block: string[] = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]!)) block.push(lines[++i]!.trim());
      value = block.join(' ');
    }
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    fields[kv[1]!] = value;
  }
  const name = fields.name?.trim() ?? '';
  const description = fields.description?.trim() ?? '';
  if (!name) return { error: 'the frontmatter needs a name' };
  if (!SKILL_NAME.test(name)) return { error: `invalid skill name ${JSON.stringify(name)} (a-z, 0-9, -; ≤ 64)` };
  if (!description) return { error: 'the frontmatter needs a description (what the skill does and when to use it)' };
  if (description.length > 1024) return { error: 'the description is longer than 1024 characters' };
  return { name, description };
}

/** Rough token estimate (4 characters per token) of a skill's context cost. */
export function skillTokens(skill: { name: string; description: string; content: string }): {
  always: number;
  on_use: number;
} {
  return {
    always: Math.ceil((skill.name.length + skill.description.length + 12) / 4),
    on_use: Math.ceil(skill.content.length / 4),
  };
}

/** SKILL.md with its frontmatter `name:` set to `name` (task VM-104: renames rewrite the file the agents get). */
export function withSkillName(content: string, name: string): string {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!m) return content;
  const head = m[1]!.replace(/^name:.*$/m, `name: ${name}`);
  return content.slice(0, m.index) + m[0].replace(m[1]!, () => head) + content.slice(m.index + m[0].length);
}
