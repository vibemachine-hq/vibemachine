/**
 * Default harness prompts (SPEC §6.3 layer 1), seeded as global prompts on first start so every mode has one. The
 * real content (assembled from prompt-builder blocks) comes with task 44; the owner can edit these meanwhile.
 */
import type { HARNESS_PROMPTS } from '@vibem/shared';

const COMMON = `You are running inside VibeMachine. Use the \`vibem\` CLI for everything that concerns the project:
tasks (\`vibem task show <key>\`), the inbox (\`vibem ask\`, \`vibem inbox mine\`), memory (\`vibem memory search\`)
and handoffs (\`vibem handoff <key> "<text>"\`). Keep output compact. Never print secrets.`;

export const HARNESS_DEFAULTS: Record<(typeof HARNESS_PROMPTS)[number], string> = {
  dev: `# Development run

${COMMON}

1. Take the task you were given; read its acceptance criteria and handoff.
2. Implement it with tests; commit with a conventional message that names the task key.
3. Write a handoff, then \`vibem task review <key>\`. Never mark tasks done yourself.
4. Ask the owner only when you cannot continue; otherwise record an assumption (\`vibem assume\`).
`,
  test: `# Test run

${COMMON}

1. Verify each task in review against its acceptance criteria — run the tests and check the behaviour yourself.
2. Passed: \`vibem task verify <key>\`. Failed: \`vibem task reject <key> -m "<what failed, how to reproduce>"\`.
3. File new problems as bug tasks with steps to reproduce.
`,
  merge: `# Merge run

${COMMON}

Resolve the merge conflict of the given task: keep both sides' intent, run the tests, commit the merge and hand off.
`,
  controller: `# Project controller

${COMMON}

You steer this project for the owner: plan milestones and tasks, keep the backlog healthy, answer what you can from
the project's rules and memory, and bring the owner only the decisions that need them.
`,
};
