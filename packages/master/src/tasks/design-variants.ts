/**
 * Design variants (VM-504, SPEC §6.2.1): with two or more `task_types.design.variants` profiles a design task is drawn once
 * per profile. Each variant is a design subtask of the task (label `design-variant:<name>`) that only the run started
 * for it takes — the scheduler starts it with the variant's provider/model/effort and accounts — and writes its proposal
 * under `docs/design/proposals/<KEY>/<name>/`. The reviewer picks one variant from a single inbox item (VM-748).
 */
import type { Config, Effort, Provider, Run, Task } from '@vibem/shared';

/** Label prefix of a variant subtask: `design-variant:<name>`. */
export const VARIANT_LABEL = 'design-variant:';
/** Label of a variant the reviewer did not pick (its subtask is cancelled, its artifacts stay). */
export const NOT_CHOSEN_LABEL = 'not-chosen';
/** A design task's own variant count: `variants:<n>` takes the first n profiles (`variants:1` = no variants). */
const COUNT_LABEL = /^variants:(\d{1,2})$/;

export interface DesignVariant {
  name: string;
  provider: Provider;
  model?: string | undefined;
  effort?: Effort | undefined;
  /** Account names the variant's runs may use (in order); empty = the design accounts. */
  accounts: string[];
}

/** The variant name of a variant subtask, else null. */
export function variantName(task: Pick<Task, 'labels'>): string | null {
  const label = task.labels.find((l) => l.startsWith(VARIANT_LABEL));
  return label ? label.slice(VARIANT_LABEL.length) || null : null;
}

/** Whether `task` is a variant subtask (a design with a variant label). */
export const isVariant = (task: Pick<Task, 'labels' | 'type' | 'parent_id'>): boolean =>
  task.type === 'design' && task.parent_id !== null && variantName(task) !== null;

/**
 * The variants a design task is drawn in: the configured profiles (named after their provider when unnamed, numbered
 * when a name repeats), cut to the task's `variants:<n>` label. Fewer than two = no variants (one design run).
 * A variant subtask itself never has variants.
 */
export function designVariants(
  config: Pick<Config, 'task_types'>,
  task: Pick<Task, 'labels' | 'type' | 'parent_id'>,
): DesignVariant[] {
  if (task.type !== 'design' || variantName(task) !== null) return [];
  const taken = new Set<string>();
  const all = config.task_types.design.variants.map((p) => {
    const base = p.name ?? p.provider;
    let name = base;
    for (let i = 2; taken.has(name); i++) name = `${base}-${i}`;
    taken.add(name);
    return { name, provider: p.provider, model: p.model, effort: p.effort, accounts: p.accounts ?? [] };
  });
  const count = task.labels.map((l) => COUNT_LABEL.exec(l)?.[1]).find((n) => n !== undefined);
  const variants = count === undefined ? all : all.slice(0, Number(count));
  return variants.length >= 2 ? variants : [];
}

/** The profile of variant subtask `task` in the current config; null when the config no longer has it. */
export function variantProfile(
  config: Pick<Config, 'task_types'>,
  parent: Pick<Task, 'labels' | 'type' | 'parent_id'>,
  task: Pick<Task, 'labels'>,
): DesignVariant | null {
  const name = variantName(task);
  // The parent's own label may have cut the list since; the subtask keeps its profile while the config has it.
  return designVariants(config, { ...parent, labels: [] }).find((v) => v.name === name) ?? null;
}

/**
 * Whether the run draws a design variant (stamped at its start, VM-2302): it has a slot of its own and is no work run of
 * its project's loop, nor of the cluster cap. Its node's `capacity.max_runs` still counts it.
 */
export const isVariantRun = (run: { stamps?: Pick<Run['stamps'], 'design_variant'> | null | undefined }): boolean =>
  !!run.stamps?.design_variant;

/**
 * The variant a run draws and the accounts it may use: its stamp, else (a run started before VM-2302) the current
 * profile of its variant task; null when it draws none.
 */
export function runVariant(
  run: Pick<Run, 'stamps' | 'task_ids'>,
  config: Pick<Config, 'task_types'>,
  getTask: (id: string) => Task | undefined,
): { name: string; accounts: string[] } | null {
  if (run.stamps?.design_variant) return run.stamps.design_variant;
  const task = run.task_ids.map(getTask).find((t) => t && isVariant(t));
  if (!task) return null;
  const parent = getTask(task.parent_id!);
  const profile = parent ? variantProfile(config, parent, task) : null;
  return { name: variantName(task)!, accounts: profile?.accounts ?? [] };
}

/** Folder of a variant's proposal: `docs/design/proposals/<KEY of the design task>/<name>/`. */
export const variantFolder = (parent: Pick<Task, 'key'>, name: string) =>
  `docs/design/proposals/${parent.key}/${name}/`;

/** Description of a variant subtask: what it draws, where, and that its siblings are not its business. */
export function variantDescription(parent: Task, variant: DesignVariant, siblings: readonly string[]): string {
  const model = [variant.provider, variant.model, variant.effort].filter(Boolean).join(' ');
  return [
    `Variant **${variant.name}** (${model}) of the design ${parent.key} ${parent.title} (VM-504): ` +
      `${siblings.length} variants of this design are drawn independently and the reviewer picks one.`,
    `Draw the whole design of ${parent.key} — its description, acceptance, answers and attachments ` +
      `(\`vibem task show ${parent.key}\`) are yours. Write only under \`${variantFolder(parent, variant.name)}\` ` +
      `(not \`docs/design/proposals/<your key>/\`); attach your screenshots to this subtask. Never read or copy the ` +
      `other variants (${siblings.filter((s) => s !== variant.name).join(', ')}).`,
    parent.description.trim() ? `## The design task\n${parent.description.trim()}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}
