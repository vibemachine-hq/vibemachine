/**
 * The project's "needs secrets" banner (task VM-1518, part 3 of VM-1483): while a project uses vault secrets or a git
 * provider this master lacks, its runs are held (VM-1517: `GET /projects/:id/secret-needs`, run starts answer 409
 * `needs_secrets`). The banner names each missing one with where it is used and offers the one next action: Add for a
 * secret (the vault's Add secret dialog with the name filled in, stored by name only unless the owner adds projects),
 * Integrations for a git provider. It disappears once nothing is missing. It sits in the sticky project header (the
 * Controller tab's chat scrolls the page to its end, which would hide anything below the header) as one line; Fix opens
 * the list.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Project, ProjectSecretNeeds, Secret } from '@vibem/shared';
import { ChevronDown, ChevronUp, KeyRound, Plus } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { api } from '../lib/api.js';
import { readSecrets } from '../lib/secrets.js';
import { plural } from '../ui/format.js';
import { lazyPage } from '../ui/lazyPage.js';
import { SECRETS_KEY } from './settings/queryKeys.js';

const SecretDialog = lazyPage(() => import('./settings/VaultSettings.js').then((m) => m.SecretDialog), {
  fallback: null,
});

/**
 * Under the `secrets` root (VM-2559): whatever changes the vault refreshes it, and so do the events of all that refers
 * to a secret (`domainsOf`). The project frame keeps the banner mounted, so nothing else would.
 */
export const secretNeedsKey = (projectId: string) => ['secrets', 'needs', projectId] as const;

export function useSecretNeeds(projectId: string, enabled = true) {
  return useQuery({
    queryKey: secretNeedsKey(projectId),
    queryFn: () => api.ops.getProjectSecretNeeds({ params: { id: projectId } }) as Promise<ProjectSecretNeeds>,
    enabled,
    staleTime: 30_000,
  });
}

/** "Runs are held: 2 secrets and the git provider are missing." */
export function heldLine(needs: Pick<ProjectSecretNeeds, 'missing'>): string {
  const secrets = needs.missing.filter((m) => m.kind === 'secret').length;
  const providers = needs.missing.filter((m) => m.kind === 'git_provider').length;
  const parts = [
    ...(secrets ? [plural(secrets, 'secret')] : []),
    ...(providers ? [providers === 1 ? 'the git provider' : plural(providers, 'git provider')] : []),
  ];
  const many = secrets + providers > 1;
  return `Runs are held: ${parts.join(' and ')} ${many ? 'are' : 'is'} missing on this master.`;
}

const ACTION =
  'inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-bd bg-s1 px-2 text-[12px] text-tx hover:bg-s2 max-md:h-11';

/**
 * Adds a missing secret. Everything the banner lists refers to its secret by name, which needs no project scope: the
 * dialog is the vault's own, not the project's, so it starts as "by name only" and shows the scope to choose (VM-2567).
 */
export function AddMissingSecret({
  name,
  existing,
  onClose,
}: {
  name: string;
  existing: readonly Secret[];
  onClose: () => void;
}) {
  return <SecretDialog project={undefined} existing={existing} replacing={null} initialName={name} onClose={onClose} />;
}

export function SecretNeedsBanner({ project }: { project: Pick<Project, 'id' | 'slug'> }) {
  const needs = useSecretNeeds(project.id);
  const qc = useQueryClient();
  const [adding, setAdding] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const secrets = useQuery({
    queryKey: SECRETS_KEY,
    queryFn: readSecrets,
    enabled: adding !== null,
  });
  const missing = needs.data?.missing ?? [];
  if (missing.length === 0) return null;
  return (
    <section
      role="status"
      aria-label="Missing secrets"
      data-testid="secret-needs"
      className="flex max-h-[50vh] min-w-0 flex-col gap-2 overflow-y-auto rounded-md border border-yellow bg-[color-mix(in_srgb,var(--yellow)_8%,var(--bg))] px-3 py-1.5 text-[13px]"
    >
      <div className="flex min-w-0 items-center gap-2">
        <KeyRound size={14} className="shrink-0 text-yellow" aria-hidden="true" />
        <span className="min-w-0 flex-1 text-[12px] font-semibold break-words text-tx">{heldLine(needs.data!)}</span>
        <button
          type="button"
          className={ACTION}
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          data-testid="secret-needs-toggle"
        >
          {open ? 'Hide' : 'Fix'}
          {open ? <ChevronUp size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
        </button>
      </div>
      {open ? (
        <ul className="flex min-w-0 flex-col gap-2 pb-1 pl-6 max-md:pl-0">
          {missing.map((m) => (
            <li key={`${m.kind}:${m.name}`} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="font-mono text-[12px] text-tx [overflow-wrap:anywhere]">{m.name}</span>
                <span className="text-[12px] text-tx2 [overflow-wrap:anywhere]">
                  {m.kind === 'git_provider' ? 'git provider' : 'secret'}
                  {m.where.length ? ` · used by ${m.where.join(', ')}` : ''}
                </span>
              </span>
              {m.kind === 'secret' ? (
                <button type="button" className={ACTION} onClick={() => setAdding(m.name)} aria-label={`Add ${m.name}`}>
                  <Plus size={12} aria-hidden="true" /> Add
                </button>
              ) : (
                <Link to="/integrations/git" className={ACTION}>
                  Connect in Integrations
                </Link>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {adding !== null && secrets.data ? (
        <AddMissingSecret
          name={adding}
          existing={secrets.data}
          onClose={() => {
            setAdding(null);
            void qc.invalidateQueries({ queryKey: secretNeedsKey(project.id) });
          }}
        />
      ) : null}
    </section>
  );
}
