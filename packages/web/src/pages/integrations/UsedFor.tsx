/**
 * "Used for" on an integration card (task VM-1757): the global roles (`integrations.roles.*`, the default of every
 * project) an integration of its kinds can fill, each a switch that writes the global layer at once. Single roles
 * (repo host, registry, deploy target) name one integration: switching on takes it over from the one that held it,
 * switching off clears the role (the master then puts the repo host back to its own default, VM-3100). List roles (issue sources, notification channels) add or drop this name. A
 * project's own choice stays in its Settings › Integrations; the card's "Used by" line lists those.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  INTEGRATION_ROLE_NAMES,
  INTEGRATION_ROLES,
  type ConfigDocument,
  type Integration,
  type IntegrationRole,
} from '@vibem/shared';
import { EXPLICIT_NULL } from '@vibem/shared/light';
import { useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { ErrorLine } from '../../ui/kit.js';
import { Toggle } from '../controls.js';

/** What each role means: its name, its switch on a card and the line under that. */
export const ROLE_USE: Readonly<Record<IntegrationRole, { label: string; use: string; hint: string }>> = {
  repo_host: {
    label: 'Repo host of new projects',
    use: 'Use for repos of new projects',
    hint: 'New projects keep their repos here. Existing projects stay where they are.',
  },
  registry: {
    label: 'Registry for project images',
    use: 'Use for project images',
    hint: 'Run and deploy images that projects build are pushed here.',
  },
  issue_sources: {
    label: 'Issue source',
    use: 'Use as issue source',
    hint: 'Its issues become tasks by the issue intake rules (each repo still opts in).',
  },
  notify: {
    label: 'Notification channel',
    use: 'Use for notifications',
    hint: 'You are notified through it; which events go where is set in Settings › Notifications.',
  },
  deploy: {
    label: 'Default deploy target',
    use: 'Use as default deploy target',
    hint: 'Offered to new pipeline steps.',
  },
};

/** The roles an integration of these kinds can fill, in role order. */
export function rolesFor(kinds: readonly string[]): IntegrationRole[] {
  return INTEGRATION_ROLE_NAMES.filter((r) => kinds.includes(INTEGRATION_ROLES[r].kind));
}

/**
 * The roles its card offers: the global repo host only where new projects can get their repos: on a git provider, the
 * built-in server or a git integration of its own (Forgejo, Bitbucket; VM-3178).
 */
export function offeredRoles(i: Pick<Integration, 'kinds' | 'migrated_from'>): IntegrationRole[] {
  const from = i.migrated_from;
  const hosts = !from || from.table === 'git_providers' || (from.table === 'builtin' && from.key === 'builtin');
  return rolesFor(i.kinds).filter((r) => r !== 'repo_host' || hosts);
}

/** The names a role value holds. */
function names(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  return typeof value === 'string' && value ? [value] : [];
}

/** Whether the global role names this integration. */
export function holds(value: unknown, name: string): boolean {
  return names(value).includes(name);
}

/** The value the role gets when the switch of `name` is set to `on`. */
export function nextRoleValue(
  role: IntegrationRole,
  value: unknown,
  name: string,
  on: boolean,
): string[] | string | null {
  if (!INTEGRATION_ROLES[role].multiple) return on ? name : null;
  const list = names(value).filter((n) => n !== name);
  return on ? [...list, name] : list;
}

/** The JSON merge patch of one role (an unset single role is stored as an explicit null, not a reset). */
export function rolePatch(role: IntegrationRole, value: string[] | string | null): Record<string, unknown> {
  return { integrations: { roles: { [role]: value === null ? { ...EXPLICIT_NULL } : value } } };
}

/** The other integration a single role names now (the one switching on takes it from), else null. */
export function heldBy(role: IntegrationRole, value: unknown, name: string): string | null {
  if (INTEGRATION_ROLES[role].multiple) return null;
  const other = names(value)[0];
  return other && other !== name ? other : null;
}

export function UsedFor({
  entry: i,
  config,
}: {
  entry: Pick<Integration, 'name' | 'kinds' | 'enabled' | 'migrated_from'>;
  /** The effective global config (`GET /config?effective=1`): the roles and the version to write against. */
  config: ConfigDocument | undefined;
}) {
  const qc = useQueryClient();
  const roles = offeredRoles(i);
  // The switches show the requested state at once and fall back to the saved one once the config is re-read (also after
  // a refused write).
  const [wanted, setWanted] = useState<Partial<Record<IntegrationRole, boolean>>>({});
  const set = useMutation({
    mutationFn: ({ role, on }: { role: IntegrationRole; on: boolean }) => {
      const value = roleValues(config)[role];
      return api.ops.patchConfig(
        { body: rolePatch(role, nextRoleValue(role, value, i.name, on)) as never },
        { ifVersion: config!.version },
      );
    },
    onSettled: async () => {
      void qc.invalidateQueries({ queryKey: ['integrations', 'project-roles'] });
      await qc.invalidateQueries({ queryKey: ['config'] });
      setWanted({});
    },
  });
  if (roles.length === 0) return null;
  const values = roleValues(config);
  return (
    <fieldset className="flex min-w-0 flex-col gap-1.5 border-t border-bd pt-2" aria-label={`${i.name} used for`}>
      <legend className="float-left mb-0.5 text-[12px] text-tx3">Default of every project</legend>
      {roles.map((role) => {
        const on = wanted[role] ?? holds(values[role], i.name);
        const other = heldBy(role, values[role], i.name);
        const { use, hint } = ROLE_USE[role];
        return (
          <div key={role} className="flex min-w-0 items-start gap-2.5 text-[13px]">
            {/* A role names only enabled integrations (the master refuses others); one already named can be cleared. */}
            <Toggle
              on={on}
              label={use}
              disabled={!config || (!on && !i.enabled)}
              saving={set.isPending}
              onChange={(next) => {
                setWanted({ [role]: next });
                set.mutate({ role, on: next });
              }}
            />
            <span className="min-w-0 pt-1.5 max-md:pt-3">
              <span className="block">{use}</span>
              <span className="block text-[12px] [overflow-wrap:anywhere] text-tx3">
                {!on && !i.enabled
                  ? 'Enable it to use it for this.'
                  : other
                    ? `${hint} Now: ${other}; switching this on replaces it.`
                    : hint}
              </span>
            </span>
          </div>
        );
      })}
      {set.error ? (
        <ErrorLine className="text-[12px] [overflow-wrap:anywhere]">{errorMessage(set.error)}</ErrorLine>
      ) : null}
    </fieldset>
  );
}

/** The effective global roles of a config document. */
function roleValues(config: ConfigDocument | undefined): Partial<Record<IntegrationRole, unknown>> {
  const eff = config?.effective as { integrations?: { roles?: Record<string, unknown> } } | undefined;
  return (eff?.integrations?.roles ?? {}) as Partial<Record<IntegrationRole, unknown>>;
}
