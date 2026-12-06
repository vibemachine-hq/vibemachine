import { RULES_SOURCE } from '@vibem/shared';
import type { SeedFile } from '../git/index.js';

/** Built-in project templates (SPEC §4.1). Only `default` exists in v1. */
export const PROJECT_TEMPLATES = ['default'] as const;
export type ProjectTemplate = (typeof PROJECT_TEMPLATES)[number];

export function isProjectTemplate(name: string): name is ProjectTemplate {
  return (PROJECT_TEMPLATES as readonly string[]).includes(name);
}

export interface TemplateContext {
  name: string;
  slug: string;
  keyPrefix: string;
  description: string;
  /** Code/reference repos with their workspace paths. */
  repos: { name: string; role: string; path: string }[];
}

/**
 * Agent rules source (`.vibemachine/rules.md`). The node generates `CLAUDE.md` and `AGENTS.md` from it at every
 * session start (SPEC §6.3, task 45) so Claude Code and Codex read the same rules; they are not committed unless the
 * project tracks them.
 */
export function rulesMarkdown(ctx: TemplateContext): string {
  const repoLines =
    ctx.repos.length > 0
      ? ctx.repos.map((r) => `- \`${r.path}/\` — ${r.role} repo \`${r.name}\``).join('\n')
      : '- (none yet — the product code lives in this workspace repo)';
  return `# ${ctx.name} — agent rules

${ctx.description.trim() || 'Describe the project goal here.'}

## Workspace
- This repo is the project workspace: agent rules, spec and \`.vibemachine/\`.
${repoLines}

## Working agreement
- Tasks, inbox, memory and progress live in VibeMachine: use \`vibem\` (\`vibem next\`, \`vibem task …\`,
  \`vibem handoff\`, \`vibem memory …\`). Task keys look like \`${ctx.keyPrefix}-1\`.
- Commit after every meaningful step; reference the task key in the message.
- Run the tests that cover your change before each commit.
- Ask the owner with \`vibem ask\` when a decision is theirs (one question per ask, with options and a recommendation); record assumptions with \`vibem assume\`.
`;
}

/** Files committed into a new workspace repo. */
export function templateFiles(template: ProjectTemplate, ctx: TemplateContext): SeedFile[] {
  void template;
  return [
    { path: RULES_SOURCE, content: rulesMarkdown(ctx) },
    {
      path: '.vibemachine/Dockerfile',
      content: `# Project run image (SPEC §3.1): extend the VibeMachine run base image with the tools this project needs.
FROM vibemachine-run:latest
`,
    },
    {
      path: '.vibemachine/README.md',
      content: `# .vibemachine

VibeMachine project files for **${ctx.name}** (slug \`${ctx.slug}\`):

- \`rules.md\` — agent rules; every run gets \`CLAUDE.md\` and \`AGENTS.md\` in the repo root generated from it
  (not committed: to keep them in git, commit them once with \`git add -f\` — tracked copies are kept up to date).
- \`Dockerfile\` — the project run image, built on \`vibemachine-run\`.
`,
    },
    {
      path: '.gitignore',
      content:
        'node_modules/\n.env\n.env.*\n# generated from .vibemachine/rules.md at run start\n/CLAUDE.md\n/AGENTS.md\n',
    },
  ];
}
