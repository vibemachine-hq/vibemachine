/**
 * "Move to another provider…" on the Repos & Git page (VM-2832; API and CLI: VM-1355): the steps done by hand first, a
 * check per repo (a dry run) and the move, which stays closed while a repo of the old provider is not on the new one.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type {
  GitProviderEntry,
  Project,
  ProjectGitProviderMoveRepo,
  ProjectGitProviderMoveResult,
} from '@vibem/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { useMe } from '../../auth/AuthGate.js';
import { api, errorMessage } from '../../lib/api.js';
import { CommandLine } from '../../ui/CommandLine.js';
import { plural } from '../../ui/format.js';
import { PROVIDER_KIND, useGitProviders } from '../../ui/git.js';
import { ErrorLine } from '../../ui/kit.js';
import { Button, Dialog, INPUT } from '../controls.js';
import { NOT_ALLOWED } from '../settings/CheckAction.js';

/** `github (GitHub)`; the name alone when it says the kind already. */
export function providerLabel(g: Pick<GitProviderEntry, 'name' | 'kind'>): string {
  const kind = PROVIDER_KIND[g.kind] ?? g.kind;
  return g.name.toLowerCase() === kind.toLowerCase() || g.name === g.kind ? kind : `${g.name} (${kind})`;
}

/** The providers a project can move to. Its own one too: it connects repos that were moved there after an import. */
export function moveTargets(providers: readonly GitProviderEntry[], current: string | null | undefined) {
  const hosts = providers.filter((g) => g.kind !== 'none');
  return [...hosts.filter((g) => g.name !== current), ...hosts.filter((g) => g.name === current)];
}

export function MoveProvider({ project }: { project: Project }) {
  const me = useMe().data;
  const [open, setOpen] = useState(false);
  const refused = me && me.scope !== 'owner' ? NOT_ALLOWED : null;
  return (
    <>
      <Button disabled={refused !== null} onClick={() => setOpen(true)}>
        Move to another provider…
      </Button>
      {refused ? <span>{refused}</span> : null}
      {open ? <MoveProviderDialog project={project} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function MoveProviderDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const qc = useQueryClient();
  const providers = useGitProviders();
  const targets = moveTargets(providers.data ?? [], project.git_provider);
  const [picked, setPicked] = useState<string | null>(null);
  const to = picked ?? targets[0]?.name ?? '';
  const call = (provider: string, dry_run: boolean) =>
    api.ops.moveProjectGitProvider({ params: { id: project.id }, body: { provider, dry_run } });
  const check = useMutation({ mutationFn: (provider: string) => call(provider, true) });
  const move = useMutation({
    mutationFn: (provider: string) => call(provider, false),
    onSuccess: () => {
      for (const root of ['projects', 'repos', 'git']) void qc.invalidateQueries({ queryKey: [root] });
      onClose();
    },
    // Refused: a repo changed since the check, so that one no longer counts.
    onError: () => check.reset(),
  });
  // A check of another provider says nothing about this one.
  const result = check.data && check.variables === to ? check.data : null;
  const busy = check.isPending || move.isPending;
  const error = move.error ?? (check.variables === to ? check.error : null) ?? providers.error;
  return (
    <Dialog
      title={`Move ${project.name} to another provider`}
      size="wide"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind={result && !result.blocking.length ? 'secondary' : 'primary'}
            disabled={!to || busy}
            onClick={() => {
              move.reset();
              check.mutate(to);
            }}
          >
            {check.isPending ? 'Checking…' : result ? 'Check again' : 'Check'}
          </Button>
          {result && !result.blocking.length ? (
            <Button kind="primary" disabled={busy} onClick={() => move.mutate(to)}>
              {move.isPending ? 'Moving…' : 'Move project'}
            </Button>
          ) : null}
        </>
      }
    >
      <MoveProviderView
        targets={providers.data ? targets : null}
        current={project.git_provider ?? null}
        to={to}
        busy={busy}
        result={result}
        error={error ? errorMessage(error) : null}
        onPick={(name) => {
          move.reset();
          setPicked(name);
        }}
      />
    </Dialog>
  );
}

export function MoveProviderView({
  targets,
  current,
  to,
  busy,
  result,
  error,
  onPick,
}: {
  /** null while the providers load. */
  targets: readonly GitProviderEntry[] | null;
  current: string | null;
  to: string;
  busy: boolean;
  result: ProjectGitProviderMoveResult | null;
  error: string | null;
  onPick: (name: string) => void;
}) {
  const others = targets?.some((g) => g.name !== current) ?? false;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {targets && !others ? (
        <p>
          {'There is no other git provider yet. '}
          <Link to="/integrations/git" className="text-blue hover:underline">
            Add one in Integrations › Git
          </Link>
        </p>
      ) : null}
      {targets?.length ? (
        <label className="flex flex-col gap-1 text-[12px]">
          New provider
          <select className={INPUT} value={to} disabled={busy} onChange={(e) => onPick(e.target.value)}>
            {targets.map((g) => (
              <option key={g.name} value={g.name}>
                {g.name === current ? `${providerLabel(g)}: the current one, connect its repos` : providerLabel(g)}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <div>
        <p className="font-semibold text-tx">Do this by hand first, for each repo</p>
        <ol className="mt-1 flex list-decimal flex-col gap-1 pl-5">
          <li>Create an empty repo on the new provider.</li>
          <li>
            {'Push the whole history there: '}
            <code className="font-mono text-[12px] [overflow-wrap:anywhere]">{'git clone --mirror <old address>'}</code>
            {', then in it '}
            <code className="font-mono text-[12px] [overflow-wrap:anywhere]">{'git push --mirror <new address>'}</code>
          </li>
          <li>Change the repo's remote here to the new address (Edit in the list of repos).</li>
        </ol>
        <p className="mt-1">Then check. The move changes nothing while a repo is missing on the new provider.</p>
      </div>
      {result ? <MoveCheck result={result} /> : null}
      {error ? <ErrorLine className="[overflow-wrap:anywhere]">{error}</ErrorLine> : null}
    </div>
  );
}

/** On the new provider, but without its access: the owner did not set the remote (VM-2856). */
function staysWithoutAccess(r: ProjectGitProviderMoveRepo): boolean {
  return r.hosted && !r.provider_access && r.remote_trusted === false;
}

function repoState(r: ProjectGitProviderMoveRepo, to: string): string {
  if (staysWithoutAccess(r)) return `is on ${to}, but gets no access: you did not set its remote. To connect it, run:`;
  if (r.hosted) return `is on ${to}`;
  if (r.provider_access_before) return `is not on ${to}; it keeps its address but loses the provider's access`;
  return 'keeps its own address and credential';
}

function MoveCheck({ result }: { result: ProjectGitProviderMoveResult }) {
  const blocking = new Set(result.blocking);
  const noAccess = result.repos.filter((r) => !blocking.has(r.name) && staysWithoutAccess(r));
  const slug = result.project?.slug;
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="move-check">
      {blocking.size ? (
        <ErrorLine className="[overflow-wrap:anywhere]">
          {`${result.blocking.join(', ')} ${blocking.size === 1 ? 'is' : 'are'} not on ${result.to}: nothing can be moved yet.`}
        </ErrorLine>
      ) : noAccess.length ? (
        <p role="status" className="text-yellow [overflow-wrap:anywhere]">
          {`The project can move, but ${noAccess.map((r) => r.name).join(', ')} ${noAccess.length === 1 ? 'stays' : 'stay'} without access to ${result.to}.`}
        </p>
      ) : (
        <p role="status" className="text-green">
          Every repo is ready.
        </p>
      )}
      {result.repos.length ? (
        <ul className="flex min-w-0 flex-col gap-2" aria-label="Check per repo">
          {result.repos.map((r) => (
            <li key={r.name} className="min-w-0 [overflow-wrap:anywhere]">
              <span className="font-mono text-tx">{r.name}</span>{' '}
              {blocking.has(r.name) ? (
                <span className="text-red">{`is not on ${result.to}: blocks the move`}</span>
              ) : (
                <span>{repoState(r, result.to)}</span>
              )}
              {noAccess.includes(r) ? (
                // The command names the remote.
                <CommandLine
                  command={`vibem repo set ${r.name}${slug ? ` --project ${slug}` : ''} --remote ${r.remote}`}
                />
              ) : (
                <span className="block font-mono text-[12px] text-tx3">{r.remote || 'no remote'}</span>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p>The project has no repos.</p>
      )}
      {result.links_removed ? (
        <p>{`The move drops ${plural(result.links_removed, 'pull request and issue link')} of the old provider.`}</p>
      ) : null}
    </div>
  );
}
