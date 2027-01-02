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
import { api, ApiError, errorMessage } from '../../lib/api.js';
import { CommandLine } from '../../ui/CommandLine.js';
import { plural } from '../../ui/format.js';
import { PROVIDER_KIND, usableHosts, useGitProviders } from '../../ui/git.js';
import { ErrorLine } from '../../ui/kit.js';
import { ExpertOnly } from '../../ui/simple.js';
import { Button, Dialog, INPUT } from '../controls.js';
import { NOT_ALLOWED } from '../../ui/notAllowed.js';

/** `github (GitHub)`; the name alone when it says the kind already. */
export function providerLabel(g: Pick<GitProviderEntry, 'name' | 'kind'>): string {
  const kind = PROVIDER_KIND[g.kind] ?? g.kind;
  return g.name.toLowerCase() === kind.toLowerCase() || g.name === g.kind ? kind : `${g.name} (${kind})`;
}

/** The providers a project can move to. Its own one too: it connects repos that were moved there after an import. */
export function moveTargets(providers: readonly GitProviderEntry[], current: string | null | undefined) {
  const hosts = usableHosts(providers, current).filter((g) => g.kind !== 'none');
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

/**
 * The owner confirms the address a repo already has (VM-3021): the same remote is sent again, which lets the provider
 * hosting it give it access (VM-2270). Only the address the check showed: another one now is refused.
 */
export async function connectRepo(
  projectId: string,
  shown: Pick<ProjectGitProviderMoveRepo, 'name' | 'remote'>,
  ops: Pick<typeof api.ops, 'getRepo' | 'updateRepo'> = api.ops,
): Promise<void> {
  const changed = `${shown.name} changed since the check. Check again.`;
  const repo = await ops.getRepo({ params: { id: projectId, repo: shown.name } });
  if (repo.remote !== shown.remote) throw new Error(changed);
  try {
    await ops.updateRepo(
      { params: { id: projectId, repo: repo.id }, body: { remote: shown.remote } },
      { ifVersion: repo.version },
    );
  } catch (err) {
    throw err instanceof ApiError && err.code === 'version_conflict' ? new Error(changed, { cause: err }) : err;
  }
}

/** Whether a move would do anything: onto the project's own provider only when a repo's access changes. */
export const movesSomething = (r: ProjectGitProviderMoveResult): boolean =>
  !r.blocking.length && (r.from !== r.to || r.repos.some((x) => x.provider_access !== x.provider_access_before));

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
  const connect = useMutation({
    mutationFn: (repo: ProjectGitProviderMoveRepo) => connectRepo(project.id, repo),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['repos'] });
      check.mutate(to);
    },
  });
  // A check of another provider says nothing about this one.
  const result = check.data && check.variables === to ? check.data : null;
  const busy = check.isPending || move.isPending || connect.isPending;
  const movable = result !== null && movesSomething(result);
  const own = to !== '' && to === project.git_provider;
  const act = own ? ['Connect repos', 'Connecting…'] : ['Move project', 'Moving…'];
  const error = move.error ?? connect.error ?? (check.variables === to ? check.error : null) ?? providers.error;
  return (
    <Dialog
      title={own ? `Connect the repos of ${project.name}` : `Move ${project.name} to another provider`}
      size="wide"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            kind={movable ? 'secondary' : 'primary'}
            disabled={!to || busy}
            onClick={() => {
              move.reset();
              connect.reset();
              check.mutate(to);
            }}
          >
            {check.isPending ? 'Checking…' : result ? 'Check again' : 'Check'}
          </Button>
          {movable ? (
            <Button kind="primary" disabled={busy} onClick={() => move.mutate(to)}>
              {move.isPending ? act[1] : act[0]}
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
          connect.reset();
          setPicked(name);
        }}
        connecting={connect.isPending ? connect.variables.name : null}
        onConnect={(repo) => {
          move.reset();
          connect.mutate(repo);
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
  connecting,
  onConnect,
}: {
  /** null while the providers load. */
  targets: readonly GitProviderEntry[] | null;
  current: string | null;
  to: string;
  busy: boolean;
  result: ProjectGitProviderMoveResult | null;
  error: string | null;
  onPick: (name: string) => void;
  /** The repo being connected. */
  connecting: string | null;
  onConnect: (repo: ProjectGitProviderMoveRepo) => void;
}) {
  const others = targets?.some((g) => g.name !== current) ?? false;
  // Its own provider (VM-3044): nothing is moved, so none of the steps by hand apply.
  const own = targets?.find((g) => g.name === to && g.name === current);
  const target = targets?.find((g) => g.name === result?.to);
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
          {own ? 'Provider' : 'New provider'}
          <select className={INPUT} value={to} disabled={busy} onChange={(e) => onPick(e.target.value)}>
            {targets.map((g) => (
              <option key={g.name} value={g.name}>
                {g.name === current ? `${providerLabel(g)}: the current one, connect its repos` : providerLabel(g)}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {own ? (
        <p>
          {`The project is on ${providerLabel(own)} already, so nothing is moved. Check shows which of its repos have no access to the provider; Connect confirms the address of such a repo and gives it access.`}
        </p>
      ) : (
        <div>
          <p className="font-semibold text-tx">Do this by hand first, for each repo</p>
          <ol className="mt-1 flex list-decimal flex-col gap-1 pl-5">
            <li>Create an empty repo on the new provider.</li>
            <li>
              {'Push the whole history there: '}
              <code className="font-mono text-[12px] [overflow-wrap:anywhere]">
                {'git clone --mirror <old address>'}
              </code>
              {', then in it '}
              <code className="font-mono text-[12px] [overflow-wrap:anywhere]">
                {'git push --mirror <new address>'}
              </code>
            </li>
            <li>Change the repo's remote here to the new address (Edit in the list of repos).</li>
          </ol>
          <p className="mt-1">Then check. The move changes nothing while a repo is missing on the new provider.</p>
        </div>
      )}
      {result ? (
        <MoveCheck
          result={result}
          toLabel={target ? providerLabel(target) : result.to}
          busy={busy}
          connecting={connecting}
          onConnect={onConnect}
        />
      ) : null}
      {error ? <ErrorLine className="[overflow-wrap:anywhere]">{error}</ErrorLine> : null}
    </div>
  );
}

/** On the new provider, but without its access: the owner did not set the remote (VM-2856). */
function staysWithoutAccess(r: ProjectGitProviderMoveRepo): boolean {
  return r.hosted && !r.provider_access && r.remote_trusted === false;
}

function repoState(r: ProjectGitProviderMoveRepo, to: string): string {
  if (staysWithoutAccess(r))
    return `is on ${to}, but gets no access: you did not set its remote. If this address is right, connect it:`;
  if (r.hosted && r.credential_removed) {
    return `is on ${to}; its access replaces the repo's own credential ${r.credential_removed}, which stays in the vault`;
  }
  if (r.hosted) return `is on ${to}`;
  if (r.provider_access_before) return `is not on ${to}; it keeps its address but loses the provider's access`;
  return 'keeps its own address and credential';
}

function MoveCheck({
  result,
  toLabel,
  busy,
  connecting,
  onConnect,
}: {
  result: ProjectGitProviderMoveResult;
  /** The name of the provider it was checked against, as the select shows it. */
  toLabel: string;
  busy: boolean;
  connecting: string | null;
  onConnect: (repo: ProjectGitProviderMoveRepo) => void;
}) {
  const blocking = new Set(result.blocking);
  const noAccess = result.repos.filter((r) => !blocking.has(r.name) && staysWithoutAccess(r));
  const slug = result.project?.slug;
  const stay = noAccess.map((r) => r.name).join(', ');
  const own = !movesSomething(result);
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="move-check">
      {blocking.size ? (
        <ErrorLine className="[overflow-wrap:anywhere]">
          {`${result.blocking.join(', ')} ${blocking.size === 1 ? 'is' : 'are'} not on ${toLabel}: nothing can be moved yet.`}
        </ErrorLine>
      ) : noAccess.length ? (
        <p role="status" className="text-yellow [overflow-wrap:anywhere]">
          {own
            ? `${stay} ${noAccess.length === 1 ? 'has' : 'have'} no access to ${toLabel}.`
            : `The project can move, but ${stay} ${noAccess.length === 1 ? 'stays' : 'stay'} without access to ${toLabel}.`}
        </p>
      ) : (
        <p role="status" className="text-green">
          {own
            ? `The project is on ${toLabel} already: there is nothing to move or connect.`
            : result.from === result.to
              ? 'Every repo is ready: Connect repos gives access to those without it.'
              : 'Every repo is ready.'}
        </p>
      )}
      {result.repos.length ? (
        <ul className="flex min-w-0 flex-col gap-2" aria-label="Check per repo">
          {result.repos.map((r) => (
            <li key={r.name} className="min-w-0 [overflow-wrap:anywhere]">
              <span className="font-mono text-tx">{r.name}</span>{' '}
              {blocking.has(r.name) ? (
                <span className="text-red">{`is not on ${toLabel}: blocks the move`}</span>
              ) : (
                <span>{repoState(r, toLabel)}</span>
              )}
              {noAccess.includes(r) ? (
                <div className="mt-1 flex min-w-0 flex-col items-start gap-1.5">
                  <span className="font-mono text-[12px] text-tx">{r.remote}</span>
                  <Button label={`Connect ${r.name}`} disabled={busy} onClick={() => onConnect(r)}>
                    {connecting === r.name ? 'Connecting…' : 'Connect'}
                  </Button>
                  <ExpertOnly>
                    <span className="text-[12px] text-tx3">Or run:</span>
                    <CommandLine
                      command={`vibem repo set ${r.name}${slug ? ` --project ${slug}` : ''} --remote ${r.remote}`}
                    />
                  </ExpertOnly>
                </div>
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
