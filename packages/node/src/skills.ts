/**
 * Delivery of a run's skills (SPEC §13.2, task 145). Both CLIs read Claude Code's `SKILL.md` format; the files are
 * written into the run container only — never into the account dir (`CLAUDE_CONFIG_DIR` / `CODEX_HOME`) or the repo:
 * - Claude: a session-only plugin `vibem` at {@link CLAUDE_SKILLS_PLUGIN} passed with `--plugin-dir` (its skills show
 *   as `vibem:<name>`; verified with Claude Code 2.1 `claude --plugin-dir … plugin details vibem`);
 * - Codex: `$HOME/.agents/skills/<name>/` with `HOME` = {@link CODEX_SKILLS_HOME} (user-level skills; verified with
 *   Codex 0.172 `codex debug prompt-input`);
 * - opencode (task VM-1154): `<OPENCODE_CONFIG_DIR>/skills/<name>/` with that variable = {@link OPENCODE_SKILLS_DIR}
 *   (an extra config dir opencode scans for skills; verified with opencode 2.4.5: the skill is listed in the prompt).
 *   opencode's Claude Code compatibility (`CLAUDE.md`, `.claude/skills` of the repo) stays on, so an opencode run sees
 *   the repo as a Claude run does.
 */
import type { RunSkill } from '@vibem/shared';

export const CLAUDE_SKILLS_PLUGIN = '/tmp/vibem-skills/vibem';
/** The run image's home (mode 1777: writable for any run uid, task 207). */
export const CODEX_SKILLS_HOME = '/home/vibem';
/** opencode's extra config dir in the run container (skills only; the config itself comes inline). */
export const OPENCODE_SKILLS_DIR = '/tmp/vibem-opencode';

export interface SkillDelivery {
  files: Record<string, string>;
  pluginDirs: string[];
  env: Record<string, string>;
}

/** `provider` is the CLI (harness) of the run: `claude`, `codex` or `opencode`. */
export function skillDelivery(provider: string, skills: readonly RunSkill[] | undefined): SkillDelivery {
  const none: SkillDelivery = { files: {}, pluginDirs: [], env: {} };
  if (!skills?.length) return none;
  const write = (root: string) => {
    const files: Record<string, string> = {};
    for (const s of skills) {
      files[`${root}/${s.name}/SKILL.md`] = s.content;
      for (const [path, content] of Object.entries(s.files)) {
        // Paths were validated by the master; refuse anything escaping the skill dir anyway.
        if (path.startsWith('/') || path.split('/').some((p) => p === '..' || p === '.' || p === '')) continue;
        files[`${root}/${s.name}/${path}`] = content;
      }
    }
    return files;
  };
  if (provider === 'claude') {
    const manifest = {
      name: 'vibem',
      version: '1.0.0',
      description: 'Skills VibeMachine enabled for this run (config skills.<mode>)',
    };
    return {
      files: {
        [`${CLAUDE_SKILLS_PLUGIN}/.claude-plugin/plugin.json`]: `${JSON.stringify(manifest, null, 2)}\n`,
        ...write(`${CLAUDE_SKILLS_PLUGIN}/skills`),
      },
      pluginDirs: [CLAUDE_SKILLS_PLUGIN],
      env: {},
    };
  }
  if (provider === 'codex') {
    return { files: write(`${CODEX_SKILLS_HOME}/.agents/skills`), pluginDirs: [], env: { HOME: CODEX_SKILLS_HOME } };
  }
  if (provider === 'opencode') {
    return {
      files: write(`${OPENCODE_SKILLS_DIR}/skills`),
      pluginDirs: [],
      env: { OPENCODE_CONFIG_DIR: OPENCODE_SKILLS_DIR },
    };
  }
  return none;
}
