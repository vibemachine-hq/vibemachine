import { INTEGRATION_ROLE_NAMES, parseExternalSecretRef, type Pipeline, type PipelineStep } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { pipelineExternalRefs } from './secret-uses.js';

const TARGETS = ['ssh', 'docker', 'portainer', 'kubernetes', 'git'] as const;

/** A git step takes a role name too (`repo_host`), and the role wins over an integration called the same. */
const isRole = (kind: (typeof TARGETS)[number], name: string) =>
  kind === 'git' && (INTEGRATION_ROLE_NAMES as readonly string[]).includes(name);

/** The integrations a pipeline names: its step targets and the secrets backends of its external refs (VM-2562). */
export function pipelineIntegrationNames(
  p: Pick<Pipeline, 'secrets' | 'steps' | 'rollback_steps' | 'triggers'>,
): string[] {
  const names = new Set<string>();
  for (const s of [...p.steps, ...p.rollback_steps]) {
    for (const kind of TARGETS) {
      const name = s.target[kind]?.integration;
      if (name && !isRole(kind, name)) names.add(name);
    }
  }
  for (const ref of pipelineExternalRefs(p)) names.add(parseExternalSecretRef(ref)!.integration);
  return [...names];
}

function renameInStep(s: PipelineStep, from: string, to: string): PipelineStep {
  for (const kind of TARGETS) {
    const target = s.target[kind];
    const name = target?.integration;
    if (name?.toLowerCase() !== from.toLowerCase()) continue;
    if (isRole(kind, name)) continue;
    return { ...s, target: { ...s.target, [kind]: { ...target, integration: to } } };
  }
  return s;
}

/**
 * The steps that name the integration `from` (any case) name it `to` after its rename (VM-2953), like the config roles
 * (VM-2454): the former name resolves only until another integration takes it. Call inside the rename's transaction.
 */
export function renameStepIntegration(repos: Pick<Repositories, 'pipelines'>, from: string, to: string): void {
  for (const p of repos.pipelines.list()) {
    const follow = (steps: Pipeline['steps']) => steps.map((s) => renameInStep(s, from, to));
    const steps = follow(p.steps);
    const rollback_steps = follow(p.rollback_steps);
    const changed = steps.some((s, i) => s !== p.steps[i]) || rollback_steps.some((s, i) => s !== p.rollback_steps[i]);
    if (changed) repos.pipelines.update(p.id, { steps, rollback_steps });
  }
}
