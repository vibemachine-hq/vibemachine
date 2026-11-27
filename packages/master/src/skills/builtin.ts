/**
 * Built-in skills shipped with VibeMachine (SPEC §13.2). Task 145 ships the library and `vibem-protocol`; the
 * controller and run skills of task 146 are added here. Versioned with the release: their hash changes with the text.
 */
export interface BuiltinSkill {
  name: string;
  content: string;
  files?: Record<string, string>;
}

const VIBEM_PROTOCOL = `---
name: vibem-protocol
description: How a VibeMachine run reports its work through the vibem CLI - task states, handoffs, assumptions, questions to the owner, memory, artifacts and packages. Use when you start, block, finish or hand off a task, need an owner decision, or are unsure which vibem command fits.
---

# Working through \`vibem\`

The run's credentials are set; every command takes \`--json\` for machine-readable output and \`--help\`.

## Task lifecycle
- \`vibem next\` - the next task for this run's mode (acceptance, handoff, answers). Nothing returned: finish.
- \`vibem task start <KEY>\` - claim it before working. \`vibem task show <KEY>\` - full details.
- \`vibem handoff <KEY> "<text>"\` - what was done, what is open, how to verify. Write it before review.
- \`vibem task review <KEY>\` - hand over for verification. Never verify or close your own work.
- Blocked: \`vibem task block <KEY> -m "<why>"\`; split big work: \`vibem task add "<title>" --parent <KEY>\`.

## Decisions and questions
- Small product choice: decide, then \`vibem assume <KEY> "<what you chose and why>"\` and continue.
- The owner must decide: \`vibem ask "<question>" --opt a=<label> --opt b=<label> --default a\`
  (non-blocking; the default applies if nobody answers).
- Irreversible or outward-facing steps (deploy, publish): \`vibem approve-request <gate> "<what>" -d "<why>"\`;
  it waits for the owner and exits 0 only when approved.

## Knowledge and output
- \`vibem memory search <words>\` before guessing; \`vibem memory add "<title>" --kind decision\` for lasting facts.
- \`vibem artifact add <file> --task <KEY>\` for screenshots, reports and logs worth keeping.
- \`vibem pkg install <attr>\` asks for a system package instead of installing it yourself.
- End of run: \`vibem summary "<what moved, what is open, what comes next>"\`.

## Errors
- Exit code 2 = usage error (read \`--help\`); 1 = the API refused or failed - the message says why (not found,
  forbidden for this run's token, conflict: re-read the object and retry once). Do not loop on a failing command.
`;

export const BUILTIN_SKILLS: readonly BuiltinSkill[] = [{ name: 'vibem-protocol', content: VIBEM_PROTOCOL }];
