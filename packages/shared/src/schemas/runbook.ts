/**
 * Runbooks (SPEC §17.34, task 456): a repeatable procedure saved from a chat — "debloat the TV again after an update",
 * "rotate the logs on the NAS" — with its steps as a prompt, inputs, requirements and the expected result. Running one
 * opens a chat session in the project whose first message is the prompt with the inputs filled in; when it ends, the
 * result is kept as a `run_summary` memory entry tagged `runbook:<name>` and a `runbook.finished` event.
 */
import { z } from 'zod';
import { BodyText, NameText, Timestamp, Ulid, Version } from './common.js';
import { named } from './registry.js';

const InputName = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,39}$/, 'lower-case letters, digits and _, starting with a letter (device_ip)');

export const RunbookInput = named(
  'RunbookInput',
  z.object({
    /** Placeholder `{{name}}` in the prompt. */
    name: InputName,
    description: z.string().trim().max(500).optional(),
    /** Used when a run gives no value; without a default the input is required. */
    default: z.string().max(2000).optional(),
  }),
);
export type RunbookInput = z.infer<typeof RunbookInput>;

export const RUNBOOK_POLICIES = ['ask', 'auto'] as const;

/**
 * What a run's sibling containers need on top of the run itself (task VM-860, SPEC §17.44.9): heavy integration test
 * services (GitLab CE, Harbor) started through Docker-in-run. Placement adds it to the run's requests, so the run only
 * lands on a node whose allocatable resources hold both; it also raises the run's Docker-in-run memory budget and the
 * per-container pids cap to it. Each amount is optional (0 = none).
 */
export const ServiceReservation = named(
  'ServiceReservation',
  z.object({
    memory_mb: z.int().min(0).max(1_048_576).optional(),
    pids: z.int().min(0).max(1_048_576).optional(),
    cpus: z.number().min(0).max(1024).optional(),
  }),
);
export type ServiceReservation = z.infer<typeof ServiceReservation>;

/** A reservation with every amount filled (0 for missing), or null when it reserves nothing. */
export function serviceAmounts(
  r: ServiceReservation | null | undefined,
): { memory_mb: number; pids: number; cpus: number } | null {
  if (!r) return null;
  const out = { memory_mb: r.memory_mb ?? 0, pids: r.pids ?? 0, cpus: r.cpus ?? 0 };
  return out.memory_mb > 0 || out.pids > 0 || out.cpus > 0 ? out : null;
}

/**
 * What starts a runbook on its own besides schedules (task VM-31): `device_online` fires when a device whose label,
 * discovered name or `vendor:product[:serial]` equals `device` (case-insensitive) comes online on a node and the
 * runbook's project may use it — through the runbook's ask/auto policy, at most once per online episode.
 */
export const RunbookTrigger = named(
  'RunbookTrigger',
  z.object({
    kind: z.literal('device_online'),
    device: z.string().trim().min(1).max(100),
  }),
);
export type RunbookTrigger = z.infer<typeof RunbookTrigger>;

export const Runbook = named(
  'Runbook',
  z.object({
    id: Ulid,
    version: Version,
    project_id: Ulid,
    name: NameText,
    /** The steps, as the agent should follow them; `{{input}}` placeholders are filled per run. */
    prompt: BodyText,
    inputs: z.array(RunbookInput).max(20),
    /** Tools and devices it needs (informational; devices are matched once device discovery exists). */
    requires: z.object({
      tools: z.array(z.string().max(100)).max(20),
      devices: z.array(z.string().max(100)).max(20),
      /** Sibling containers its run starts (heavy test services, task VM-860); absent = none. */
      resources: ServiceReservation.optional(),
    }),
    expected_result: z.string().max(4000),
    /** Scheduled and triggered runs (tasks 457, VM-31): `ask` = an inbox item first (default), `auto` = run and report. */
    policy: z.enum(RUNBOOK_POLICIES),
    /** Starts (or asks to start) it when a device comes online (task VM-31); null = none. */
    trigger: RunbookTrigger.nullable(),
    created_by: z.string(),
    created_at: Timestamp,
    updated_at: Timestamp,
    /** The newest run of it and when it ended (null while running or never run). */
    last_run_id: Ulid.nullable(),
    last_run_at: Timestamp.nullable(),
  }),
);
export type Runbook = z.infer<typeof Runbook>;

const Requires = z
  .object({
    tools: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
    devices: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
    /** null removes the reservation (patch). */
    resources: ServiceReservation.nullable().optional(),
  })
  .optional();

const uniqueInputs = (inputs: readonly { name: string }[] | undefined) =>
  !inputs || new Set(inputs.map((i) => i.name)).size === inputs.length;

export const RunbookCreate = named(
  'RunbookCreate',
  z.object({
    name: NameText,
    prompt: BodyText.refine((s) => s.trim().length > 0, 'the steps are required'),
    inputs: z.array(RunbookInput).max(20).refine(uniqueInputs, 'input names must be unique').optional(),
    requires: Requires,
    expected_result: z.string().max(4000).optional(),
    policy: z.enum(RUNBOOK_POLICIES).optional(),
    trigger: RunbookTrigger.nullable().optional(),
  }),
);
export type RunbookCreate = z.infer<typeof RunbookCreate>;

export const RunbookPatch = named(
  'RunbookPatch',
  z.object({
    name: NameText.optional(),
    prompt: BodyText.refine((s) => s.trim().length > 0, 'the steps are required').optional(),
    inputs: z.array(RunbookInput).max(20).refine(uniqueInputs, 'input names must be unique').optional(),
    requires: Requires,
    expected_result: z.string().max(4000).optional(),
    policy: z.enum(RUNBOOK_POLICIES).optional(),
    /** null removes the trigger. */
    trigger: RunbookTrigger.nullable().optional(),
  }),
);
export type RunbookPatch = z.infer<typeof RunbookPatch>;

/** `POST /runbooks/:id/run`: values of the runbook's inputs; optional model choice like a chat. */
export const RunbookRunRequest = named(
  'RunbookRunRequest',
  z.object({
    inputs: z.record(InputName, z.string().max(2000)).optional(),
    node: z.string().optional(),
  }),
);
export type RunbookRunRequest = z.infer<typeof RunbookRunRequest>;

const PLACEHOLDER = /\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/g;

/**
 * The values a run of the runbook uses: the given ones, defaults for the rest. Throws an Error naming an unknown input
 * or a required one without value (also used to check a schedule's inputs, task 460).
 */
export function runbookInputValues(
  rb: Pick<Runbook, 'inputs'>,
  values: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const known = new Set(rb.inputs.map((i) => i.name));
  const unknown = Object.keys(values).filter((k) => !known.has(k));
  if (unknown.length) throw new Error(`unknown input${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`);
  const filled: Record<string, string> = {};
  const missing: string[] = [];
  for (const i of rb.inputs) {
    const v = values[i.name] ?? i.default;
    if (v === undefined) missing.push(i.name);
    else filled[i.name] = v;
  }
  if (missing.length === 1) throw new Error(`input ${missing[0]} is required`);
  if (missing.length) throw new Error(`inputs ${missing.join(', ')} are required`);
  return filled;
}

/** `{{name}}` placeholders of a prompt that are not declared inputs (task 460: saved runbooks must not have them). */
export function undeclaredPlaceholders(prompt: string, inputs: readonly { name: string }[] = []): string[] {
  const known = new Set(inputs.map((i) => i.name));
  const out = new Set<string>();
  for (const m of prompt.matchAll(PLACEHOLDER)) if (!known.has(m[1]!)) out.add(m[1]!);
  return [...out];
}

/**
 * The first message of a runbook run: the steps with `{{input}}` filled (defaults for missing values), the inputs and
 * the expected result. Throws an Error naming a required input without value or an unknown one.
 */
export function runbookMessage(
  rb: Pick<Runbook, 'name' | 'prompt' | 'inputs' | 'expected_result' | 'requires'>,
  values: Readonly<Record<string, string>> = {},
): string {
  const filled = runbookInputValues(rb, values);
  const steps = rb.prompt.replace(PLACEHOLDER, (m, name: string) => filled[name] ?? m);
  const lines = [`Run the runbook "${rb.name}".`, '', steps.trim()];
  if (rb.inputs.length) {
    lines.push('', 'Inputs:');
    for (const i of rb.inputs) lines.push(`- ${i.name} = ${filled[i.name]}`);
  }
  const needs = [...rb.requires.tools, ...rb.requires.devices];
  if (needs.length) lines.push('', `Needs: ${needs.join(', ')}.`);
  if (rb.expected_result.trim()) lines.push('', `Expected result: ${rb.expected_result.trim()}`);
  lines.push(
    '',
    'When you are done, say in one short paragraph what you did and whether the expected result holds; if a step ' +
      'failed or needs the owner, say which and why.',
  );
  return lines.join('\n');
}

/** Memory tag of a runbook's run summaries: `runbook:<name as a slug>`. */
export function runbookTag(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return `runbook:${slug || 'unnamed'}`;
}
