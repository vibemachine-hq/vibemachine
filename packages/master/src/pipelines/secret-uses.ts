/**
 * The vault secrets a pipeline names (task VM-2190): its `secrets`, the credentials of its step targets (ssh key or
 * password, docker TLS files), secret header values and webhook trigger keys. They show in the secrets list's
 * `used_by`, follow a secret's rename, and a pipeline lacking one says "needs secret X" (its page and dry-run).
 * External refs (`<integration>:<path>#<key>`) are the secrets integration's business and not listed.
 */
import { parseExternalSecretRef, type Pipeline, type PipelineStep } from '@vibem/shared';
import type { SecretReference } from '../secrets/inline.js';
import { secretRefsOf } from './executor.js';

type Def = Pick<Pipeline, 'secrets' | 'steps' | 'rollback_steps' | 'triggers'>;

/** Every secret the definition names: vault secrets and external refs. */
function namedSecrets(def: Def): string[] {
  const names = new Set(secretRefsOf(def));
  for (const t of def.triggers) if (t.type === 'webhook') names.add(t.secret);
  return [...names].sort();
}

/** Every vault secret name the definition uses (no external refs), sorted. */
export function pipelineSecretNames(def: Def): string[] {
  return namedSecrets(def).filter((n) => !parseExternalSecretRef(n));
}

/** The external refs the definition uses; they follow a rename of their integration (VM-2322). */
export function pipelineExternalRefs(def: Def): string[] {
  return namedSecrets(def).filter((n) => parseExternalSecretRef(n));
}

/** The secrets of `def` the vault lacks: what the pipeline needs before it can run. */
export function missingPipelineSecrets(def: Def, vault: { get(name: string): unknown } | undefined): string[] {
  if (!vault) return [];
  return pipelineSecretNames(def).filter((n) => !vault.get(n));
}

/**
 * `used_by` entries of the pipelines (`slugOf`: a project id's slug). A former name counts for the secret it was renamed
 * to (`renamedTo`, VM-2296): a pipeline put back to an older version still uses it.
 */
export function* pipelineSecretUses(
  pipelines: readonly Pipeline[],
  slugOf: (projectId: string) => string | undefined,
  renamedTo?: (name: string) => string | undefined,
): Iterable<SecretReference> {
  for (const p of pipelines) {
    const where = p.project_id ? (slugOf(p.project_id) ?? p.project_id) : 'global';
    for (const name of pipelineSecretNames(p)) {
      yield { secret: renamedTo?.(name) ?? name, kind: 'pipeline', id: p.id, label: `pipeline ${p.name} (${where})` };
    }
  }
}

const swap = (name: string | undefined, from: string, to: string) => (name === from ? to : name);

function renameInStep(s: PipelineStep, from: string, to: string): PipelineStep {
  const t = { ...s.target };
  if (t.ssh) {
    t.ssh = { ...t.ssh };
    if (t.ssh.key_secret) t.ssh.key_secret = swap(t.ssh.key_secret, from, to)!;
    if (t.ssh.password_secret) t.ssh.password_secret = swap(t.ssh.password_secret, from, to)!;
  }
  if (t.docker) {
    t.docker = { ...t.docker };
    for (const k of ['ca_secret', 'cert_secret', 'key_secret'] as const) {
      if (t.docker[k]) t.docker[k] = swap(t.docker[k], from, to)!;
    }
  }
  if (t.http?.headers) {
    t.http = {
      ...t.http,
      headers: Object.fromEntries(
        Object.entries(t.http.headers).map(([k, v]) => [
          k,
          typeof v !== 'string' && v.secret === from ? { secret: to } : v,
        ]),
      ),
    };
  }
  return { ...s, target: t };
}

/**
 * The fields of `p` with secret `from` renamed to `to`, or null when it does not name `from` (a secret rename moves
 * every reference with it, task VM-105; the same for an external ref whose integration was renamed, VM-2322).
 */
export function renamePipelineSecret(
  p: Pipeline,
  from: string,
  to: string,
): Pick<Pipeline, 'secrets' | 'steps' | 'rollback_steps' | 'triggers'> | null {
  if (!namedSecrets(p).includes(from)) return null;
  return {
    secrets: p.secrets.map((s) => (s.secret === from ? { ...s, secret: to } : s)),
    steps: p.steps.map((s) => renameInStep(s, from, to)),
    rollback_steps: p.rollback_steps.map((s) => renameInStep(s, from, to)),
    triggers: p.triggers.map((t) => (t.type === 'webhook' && t.secret === from ? { ...t, secret: to } : t)),
  };
}
