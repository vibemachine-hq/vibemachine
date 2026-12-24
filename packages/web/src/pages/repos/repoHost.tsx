/**
 * The project's repo host as the Repos & Git cards ask it (VM-2838, VM-2839): the operations of its `repo_host`
 * integration, run by the master, which checks the rights and the repo.
 */
import { useQuery } from '@tanstack/react-query';
import type { IntegrationOp, IntegrationOpResult } from '@vibem/shared';
import { ApiError } from '@vibem/shared/light';
import { ArrowUpRight } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.js';
import { safeHref } from '../../transcript/markdown.js';

export type HostOps = Pick<IntegrationOp, 'name' | 'allowed'>[];

export const hostOpsKey = (projectId: string) => ['repo-host', 'ops', projectId] as const;

export async function hostOp<T>(
  project: string,
  op: string,
  args: Record<string, string | number | boolean>,
): Promise<T> {
  const r = (await api.ops.callIntegrationOp({
    params: { ref: 'repo_host', op },
    body: { args, project },
  })) as IntegrationOpResult;
  return r.result as T;
}

/** The operations of the project's repo host; [] when the project has none. */
export function useHostOps(projectId: string, enabled = true) {
  return useQuery({
    queryKey: hostOpsKey(projectId),
    enabled,
    staleTime: 5 * 60_000,
    queryFn: async (): Promise<HostOps> => {
      try {
        return (await api.ops.getIntegrationOps({ params: { ref: 'repo_host' }, query: { project: projectId } }))
          .items as HostOps;
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return [];
        throw err;
      }
    },
  });
}

/** Whether an operation is there: offered, refused for the reader, or not known to the provider. */
export type Offer = 'yes' | 'refused' | 'no';

export function offerOf(ops: HostOps | undefined, name: string): Offer {
  const op = ops?.find((o) => o.name === name);
  return op ? (op.allowed ? 'yes' : 'refused') : 'no';
}

/** The repo is not on this provider, or its address was not confirmed: a fact to state, not a failure to retry. */
export function notHosted(error: unknown): string | null {
  const reason = error instanceof ApiError ? (error.details as { reason?: string } | undefined)?.reason : undefined;
  return reason === 'not_project_resource' ? errorMessage(error) : null;
}

/** An http(s) address from outside; null for anything else. */
export const httpHref = (url: string): string | null => (/^https?:/i.test(url.trim()) ? safeHref(url) : null);

/** A link to the provider; an address that is no http(s) link is left out. */
export function ProviderLink({ url, what }: { url: string; what: string }) {
  const href = httpHref(url);
  if (!href) return null;
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      aria-label={`Open ${what} on the git provider`}
      className="inline-flex shrink-0 items-center gap-0.5 text-[12px] text-blue hover:underline max-md:min-h-11"
    >
      Provider
      <ArrowUpRight size={12} aria-hidden="true" />
    </a>
  );
}

export const WRAP = 'min-w-0 [overflow-wrap:anywhere]';
