/**
 * The prompt of a pipeline `agent` step's run (task VM-1190, SPEC §17.45.10): instead of the mode's task loop the run
 * gets the step's instruction and the values of its inputs (vars and earlier steps' outputs; never secrets) and
 * reports its result with `vibem verdict`, which the agent target turns into the step's result.
 */
import type { RunPipelineStep } from '@vibem/shared';

/** Longest input value shown in the prompt (outputs are capped by the executor already). */
const MAX_INPUT_CHARS = 2000;

export function pipelineStepHarness(step: RunPipelineStep, mode: string): string {
  const inputs = Object.entries(step.inputs);
  // A research step's dev run (VM-1905) is a research session to the agent.
  const session = step.kind ?? mode;
  const lines = [
    `You are the \`agent\` step "${step.step}" of pipeline "${step.pipeline}" (pipeline run ${step.pipeline_run_id}), ` +
      `a ${session} session. Do only what the instruction below asks: take no tasks (no \`vibem next\`, no ` +
      '`vibem task …`), file nothing and change nothing it does not ask for.',
    '',
    'When you know the result, give it: `vibem verdict pass -m "<why>"` or `vibem verdict fail -m "<why>"` (one ' +
      'line of evidence). The step passes only on pass; ending without a verdict fails it, and so does a run that is ' +
      'stopped. Then end with a short `vibem summary` of what you checked and found.',
    '',
    '## Instruction',
    step.instruction.trim(),
  ];
  if (inputs.length) {
    lines.push('', '## Inputs');
    for (const [name, value] of inputs) {
      const v = value.length > MAX_INPUT_CHARS ? `${value.slice(0, MAX_INPUT_CHARS)}… (truncated)` : value;
      lines.push(v.includes('\n') ? `- ${name}:\n\`\`\`\n${v}\n\`\`\`` : `- ${name}: ${v}`);
    }
  }
  return lines.join('\n');
}
