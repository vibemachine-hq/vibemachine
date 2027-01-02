/** Comparing and filling in rulesets of the repo settings (VM-3189), for any git host. */
import type { RepoRulesetInput, RepoRulesetSpec } from '@vibem/shared';

/** The ruleset to send: what `given` leaves out (bypass list, conditions, a rule's parameters) is as the host has it. */
export function completeRuleset(given: RepoRulesetInput, current: RepoRulesetSpec | undefined): RepoRulesetSpec {
  const bypass = given.bypass_actors ?? current?.bypass_actors;
  const conditions = given.conditions ?? current?.conditions;
  // A type may occur more than once: the n-th of the one list belongs to the n-th of the other.
  const left = [...(current?.rules ?? [])];
  return {
    name: given.name,
    target: given.target,
    enforcement: given.enforcement,
    ...(bypass ? { bypass_actors: bypass } : {}),
    ...(conditions ? { conditions } : {}),
    rules: given.rules.map((rule) => {
      const at = left.findIndex((r) => r.type === rule.type);
      const now = at < 0 ? undefined : left.splice(at, 1)[0];
      const parameters = { ...now?.parameters, ...rule.parameters };
      return { type: rule.type, ...(Object.keys(parameters).length ? { parameters } : {}) };
    }),
  };
}

/** Same rules in effect: the order of lists does not matter, nor whether an empty or switched-off field is named. */
export function sameRuleset(a: RepoRulesetSpec, b: RepoRulesetSpec): boolean {
  // A host that does not show the bypass list may have one: then an empty one is not known to be the same.
  if (!a.bypass_actors !== !b.bypass_actors) return false;
  return canonical(a) === canonical(b);
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).sort().join(',')}]`;
  if (!v || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  const fields = Object.entries(v)
    .filter(([, x]) => x !== undefined && x !== null && x !== false && !(Array.isArray(x) && !x.length))
    .map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`);
  return `{${fields.sort().join(',')}}`;
}
