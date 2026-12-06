/**
 * Dangling references in settings (task VM-235, VM-124 part 3): names in a config layer that no account, secret, MCP
 * server or skill answers to, from `GET /config/check`. The settings pages provide them for their layer; every config
 * row shows its own as "missing <kind>: <name>" with Remove (stages the value without the name) and a link to where
 * the missing thing is created.
 */
import { useQuery } from '@tanstack/react-query';
import type { ConfigCheck } from '@vibem/shared';
import { X } from 'lucide-react';
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api } from '../lib/api.js';
import { Button } from '../pages/controls.js';
import { Pill } from './kit.js';

export interface DanglingRef {
  /** account | secret | mcp | skill */
  kind: string;
  names: readonly string[];
}

export type DanglingMap = ReadonlyMap<string, readonly DanglingRef[]>;

const EMPTY: DanglingMap = new Map();
const DanglingContext = createContext<DanglingMap>(EMPTY);

/** Under `['config']`, so a saved config change refetches it. */
export const CONFIG_CHECK_KEY = ['config', 'check'] as const;

/** The dangling references of one layer by config path (`project` = that project's override). */
export function danglingOf(check: ConfigCheck | undefined, projectId: string | null): DanglingMap {
  const map = new Map<string, DanglingRef[]>();
  for (const d of check?.dangling ?? []) {
    if (projectId === null ? d.layer !== 'global' : d.project_id !== projectId) continue;
    map.set(d.path, [...(map.get(d.path) ?? []), { kind: d.kind, names: d.names }]);
  }
  return map;
}

/** Provides the layer's dangling references to the config rows below (global: `projectId` null). */
export function DanglingProvider({ projectId, children }: { projectId: string | null; children: ReactNode }) {
  const q = useQuery({
    queryKey: CONFIG_CHECK_KEY,
    queryFn: () => api.ops.checkConfig({}) as Promise<ConfigCheck>,
    staleTime: 30_000,
  });
  const map = useMemo(() => danglingOf(q.data, projectId), [q.data, projectId]);
  return <DanglingContext.Provider value={map}>{children}</DanglingContext.Provider>;
}

export function useDangling(path: string): readonly DanglingRef[] {
  return useContext(DanglingContext).get(path) ?? [];
}

const KIND_LABEL: Record<string, string> = {
  account: 'account',
  secret: 'secret',
  mcp: 'MCP server',
  skill: 'skill',
  project: 'project',
};

/** Where the missing thing is created (null = nowhere to send the owner). */
export function fixHref(kind: string): string | null {
  return (
    (
      {
        account: '/integrations/ai',
        secret: '/settings/secrets',
        mcp: '/integrations/mcp',
        skill: '/settings/skills',
        project: '/projects',
      } as Record<string, string>
    )[kind] ?? null
  );
}

/** Whether the value still names `name` (a list entry, the string itself or an object key). */
export function names(value: unknown, name: string): boolean {
  if (Array.isArray(value)) return value.includes(name);
  if (typeof value === 'string') return value === name;
  if (value && typeof value === 'object') return Object.hasOwn(value, name);
  return false;
}

/** The value without `name`: dropped from a list, a string becomes null, an object loses the key. */
export function withoutName(value: unknown, name: string): unknown {
  if (Array.isArray(value)) return value.filter((v) => v !== name);
  if (typeof value === 'string') return value === name ? null : value;
  if (value && typeof value === 'object') {
    const { [name]: _gone, ...rest } = value as Record<string, unknown>;
    return rest;
  }
  return value;
}

/**
 * The missing names of a row that its current value (with pending edits) still holds, each with Remove and a link to
 * create it. Nothing when the row has none.
 */
export function DanglingRefs({
  refs,
  value,
  onRemove,
  disabled = false,
}: {
  refs: readonly DanglingRef[];
  value: unknown;
  onRemove: (next: unknown) => void;
  disabled?: boolean;
}) {
  const items = refs.flatMap((r) => r.names.filter((n) => names(value, n)).map((n) => ({ kind: r.kind, name: n })));
  if (items.length === 0) return null;
  return (
    <ul aria-label="Missing references" className="flex flex-col gap-1">
      {items.map(({ kind, name }) => {
        const href = fixHref(kind);
        const label = KIND_LABEL[kind] ?? kind;
        return (
          <li key={`${kind}:${name}`} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[12px]">
            <Pill tone="red">{`missing ${label}`}</Pill>
            <span className="min-w-0 truncate font-mono text-tx2" title={name}>
              {name}
            </span>
            <span className="inline-flex items-center gap-2">
              {href ? (
                <Link to={href} className="text-blue hover:underline">
                  {kind === 'account' ? 'Accounts' : `Add ${label}`}
                </Link>
              ) : null}
              <Button
                label={`Remove ${name}`}
                title={`No ${label} has this name; remove it from this setting`}
                disabled={disabled}
                square
                onClick={() => onRemove(withoutName(value, name))}
              >
                <X size={14} aria-hidden="true" />
              </Button>
            </span>
          </li>
        );
      })}
    </ul>
  );
}
