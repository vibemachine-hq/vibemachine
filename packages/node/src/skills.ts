/**
 * Delivery of a run's skills (SPEC §13.2, task 145). Both CLIs read Claude Code's `SKILL.md` format; the files are
 * written into the run container only — never into the account dir (`CLAUDE_CONFIG_DIR` / `CODEX_HOME`) or the repo:
 * - Claude: a session-only plugin `vibem` at {@link CLAUDE_SKILLS_PLUGIN} passed with `--plugin-dir` (its skills show
 *   as `vibem:<name>`; verified with Claude Code 2.1 `claude --plugin-dir … plugin details vibem`);
 * - Codex: `$HOME/.agents/skills/<name>/` with `HOME` = {@link CODEX_SKILLS_HOME} (user-level skills; verified with
 *   Codex 0.172 `codex debug prompt-input`);
 */
import type { RunSkill } from '@vibem/shared';

export const CLAUDE_SKILLS_PLUGIN = '/tmp/vibem-skills/vibem';
/** The run image's home (mode 1777: writable for any run uid, task 207). */
export const CODEX_SKILLS_HOME = '/home/vibem';

export interface SkillDelivery {
  files: Record<string, string>;
  pluginDirs: string[];
  env: Record<string, string>;
}

/** `provider` is the CLI (harness) of the run: `claude` or `codex`. */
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
  return none;
}
