// Zod-free (exported by `@vibem/shared/light` for the CLI).
/**
 * Rules (VM-1735, SPEC §6.3.2): the run instructions of a layer (global or one project) live in the prompt store as
 * `rules` (every run) and `rules.<mode>` (dev, test or merge runs; research and design runs read the dev ones), so
 * they are versioned and revertible like prompts. Every layer's rules are added to the harness: global, then project.
 */
export const RULE_MODES = ['dev', 'test', 'merge'] as const;
export type RuleMode = (typeof RULE_MODES)[number];
/** The prompt of a layer's common rules. */
export const RULES_PROMPT = 'rules';
/** Most characters of one rules text (the size the old `prompt_builder.*.extra` allowed). */
export const RULES_MAX_CHARS = 8000;

/** The prompt name of a layer's rules: `rules` (common, `mode` null) or `rules.<mode>`. */
export function rulesPromptName(mode: RuleMode | null): string {
  return mode ? `${RULES_PROMPT}.${mode}` : RULES_PROMPT;
}

/** The mode of a rules prompt name (`null` = the common rules), or undefined when `name` is no rules prompt. */
export function ruleModeOf(name: string): RuleMode | null | undefined {
  if (name === RULES_PROMPT) return null;
  const mode = name.startsWith(`${RULES_PROMPT}.`) ? name.slice(RULES_PROMPT.length + 1) : '';
  return (RULE_MODES as readonly string[]).includes(mode) ? (mode as RuleMode) : undefined;
}
