// Guard (task VM-325): every POST route whose answer has a secret-named string field is marked `returnsSecret`, so
// the master never stores its body for `Idempotency-Key` replays. Fields named like a secret that only name a vault
// entry are listed below with the reason.
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { RouteDef } from './route.js';
import { routes } from './routes.js';

const SECRET_FIELD = /^(secret|token|script|password|private_key|join_token)$/;

/** `operationId path` of fields that hold the NAME of a vault secret, not a value. */
const SECRET_NAMES = new Set([
  'createAutomation .then|3.secret',
  // Project templates (VM-777): a webhook rule's secret name, never a value.
  'createTemplate .bundle.automations[].then|3.secret',
  'saveProjectTemplate .bundle.automations[].then|3.secret',
  'updateTemplate .bundle.automations[].then|3.secret',
  // `importMcp .servers[].env{}|2.secret` is a vault secret name or an external ref (VM-1217): a union the walker does
  // not report as a string field; never a value.
  'importMcp .secrets[].secret',
  'cordonNode .env[].secret',
  'uncordonNode .env[].secret',
  'drainNode .env[].secret',
  'addNodeMount .env[].secret',
  'createAccount .secret',
  // VM-2176: the vault secret holding the repo's SSH key (its name; null = the project deploy key).
  'testRepoAccess .key.secret',
  'testRemoteAccess .key.secret',
  // Pipelines (VM-987): the webhook trigger's `secret`, `.secrets[].secret` and http header `{secret}` are vault secret
  // names or external refs (VM-1218): a union the walker does not report as a string field; never values.
  // Integrations (VM-817): `.auth.secret` is a vault secret name or an external ref (VM-852), a union the walker
  // does not report as a string field; never a value.
  'refreshAccountLimits .account.secret',
  'checkAccountLogin .account.secret',
  'finishSetupToken .secret',
]);

type Def = { type: string } & Record<string, unknown>;
const defOf = (s: unknown): Def | undefined => (s as { _zod?: { def: Def } })._zod?.def;
const WRAPPERS = new Set(['optional', 'nullable', 'default', 'readonly', 'catch', 'nonoptional']);

/** Paths of string fields with a secret-like name in a response schema. */
function secretFields(schema: unknown, path = '', out: string[] = [], seen = new Set<unknown>()): string[] {
  const def = defOf(schema);
  if (!def || seen.has(schema)) return out;
  seen.add(schema);
  if (WRAPPERS.has(def.type)) return secretFields(def.innerType, path, out, seen);
  switch (def.type) {
    case 'object':
      for (const [key, value] of Object.entries(def.shape as Record<string, z.ZodType>)) {
        let inner: unknown = value;
        while (WRAPPERS.has(defOf(inner)?.type ?? '')) inner = defOf(inner)?.innerType;
        if (SECRET_FIELD.test(key) && defOf(inner)?.type === 'string') out.push(`${path}.${key}`);
        secretFields(value, `${path}.${key}`, out, seen);
      }
      break;
    case 'union':
      (def.options as unknown[]).forEach((o, i) => secretFields(o, `${path}|${i}`, out, seen));
      break;
    case 'array':
      secretFields(def.element, `${path}[]`, out, seen);
      break;
    case 'record':
      secretFields(def.valueType, `${path}{}`, out, seen);
      break;
    case 'pipe':
      secretFields(def.in, path, out, seen);
      secretFields(def.out, path, out, seen);
      break;
    case 'intersection':
      secretFields(def.left, path, out, seen);
      secretFields(def.right, path, out, seen);
      break;
  }
  return out;
}

const all = Object.values(routes) as RouteDef[];

describe('routes returning secrets (VM-325)', () => {
  it('finds the secret fields it is meant to find', () => {
    expect(secretFields(routes.createToken.response)).toEqual(['.secret']);
    expect(secretFields(routes.createProvisionJoinToken.response)).toEqual(['.script']);
  });

  it('every POST route with a secret field in its answer is marked returnsSecret', () => {
    const unmarked = all
      .filter((r) => r.method === 'POST' && !r.returnsSecret)
      .flatMap((r) => secretFields(r.response).map((p) => `${r.operationId} ${p}`))
      .filter((f) => !SECRET_NAMES.has(f));
    expect(unmarked).toEqual([]);
  });

  it('the allowlist has no stale entries; only POST routes are marked', () => {
    const found = new Set(all.flatMap((r) => secretFields(r.response).map((p) => `${r.operationId} ${p}`)));
    expect([...SECRET_NAMES].filter((f) => !found.has(f))).toEqual([]);
    expect(all.filter((r) => r.returnsSecret && r.method !== 'POST').map((r) => r.operationId)).toEqual([]);
    expect(
      all
        .filter((r) => r.returnsSecret)
        .map((r) => r.operationId)
        .sort(),
    ).toEqual([
      'bootstrapTestMachine',
      'createNodeJoinToken',
      'createProvisionJoinToken',
      'createProvisionToken',
      'createRepoPushToken',
      'createToken',
      // The encrypted vault file (VM-1481): never stored for a replay.
      'exportSecrets',
      'joinNode',
      'registerProbe',
    ]);
  });
});
