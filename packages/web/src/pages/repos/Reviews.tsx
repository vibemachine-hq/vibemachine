/**
 * Review view (SPEC §17.13, task VM-775 on VM-21's backend): the pull requests VibeMachine opened for runs of repos with
 * integration `pull_request` and the issues it synced into tasks — state, tasks, run, a link to the provider and the
 * newest review comments (`git.comment` events) — with "Sync now" (`POST /projects/:id/git/sync`). Reviewing and
 * merging happen on the provider; requested changes come back to the tasks as notes. Shown on the Repos tab once a repo
 * uses pull requests or issue sync, or links exist. In expert mode "All" lists every pull request and issue of a repo at
 * its provider (VM-2839, AllReviews.tsx), so the card also shows where the provider lists them.
 */
import { type BoardTask } from '../board/boardData.js';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ActivityEvent, GitLink, GitSyncReport, Project, Repo, Task } from '@vibem/shared';
import { ArrowUpRight, CircleDot, GitPullRequest, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { useEventListener } from '../../lib/events.js';
import { ago, fullTime } from '../../ui/format.js';
import { Pill, type Tone, Card, CardHeader, ErrorLine, Note, LoadError, QueryLoadError } from '../../ui/kit.js';
import { runHref } from '../../ui/projects.js';
import { useBoardTasks } from '../board/useBoard.js';
import { useKitMode } from '../../ui/simple.js';
import { Button, Segmented } from '../controls.js';
import { shortRun } from '../runs/model.js';
import { AllReviews, offeredKinds, REVIEW_KINDS } from './AllReviews.js';
import { linkComments, syncReportText, type GitComment } from './model.js';
import { offerOf, useHostOps } from './repoHost.js';

/** Under the `git` root: `git.*` events refresh them (lib/events). */
export const gitLinksKey = (projectId: string, taskId?: string) =>
  (taskId ? ['git', 'links', projectId, taskId] : ['git', 'links', projectId]) as readonly string[];
const commentsKey = (projectId: string) => ['activity', 'git-comments', projectId] as const;

const RECENT_LINKS = 100;

/** The project's newest git links, or a task's (`taskId`). */
export function useGitLinks(projectId: string, taskId?: string, enabled = true) {
  return useQuery({
    queryKey: gitLinksKey(projectId, taskId),
    enabled,
    queryFn: async () =>
      (
        (await api.ops.listGitLinks({
          params: { id: projectId },
          query: { limit: RECENT_LINKS, ...(taskId ? { filter: { task_ids: taskId } } : {}) } as never,
        })) as { items: GitLink[] }
      ).items,
  });
}

/**
 * Every open link of the project: the newest page may hold none of them (VM-2696). Asked only when that page is full, a
 * shorter one is the whole list.
 */
function useOpenLinks(projectId: string, enabled: boolean) {
  return useQuery({
    queryKey: [...gitLinksKey(projectId), 'open'],
    enabled,
    queryFn: async () =>
      (
        (await api.ops.listGitLinks({
          params: { id: projectId },
          query: { limit: 500, filter: { state: 'open' } } as never,
        })) as { items: GitLink[] }
      ).items,
  });
}

const STATE_TONE: Record<GitLink['state'], Tone> = { open: 'blue', merged: 'green', closed: 'tx3' };

/** What the issue intake did with an issue that is not (only) its own task (task VM-1227). */
const INTAKE_PILL: Record<Exclude<NonNullable<GitLink['intake']>, 'task'>, { label: string; tone: Tone }> = {
  pending: { label: 'waiting for you', tone: 'yellow' },
  ignored: { label: 'ignored', tone: 'tx3' },
  declined: { label: 'declined', tone: 'tx3' },
  merged: { label: 'merged into a task', tone: 'blue' },
};

export function GitLinkState({ link }: { link: Pick<GitLink, 'state' | 'kind'> }) {
  return <Pill tone={STATE_TONE[link.state]}>{link.state}</Pill>;
}

/** `#12 title ↗` to the provider, in a new tab. */
export function GitLinkAnchor({
  link,
  className = '',
}: {
  link: Pick<GitLink, 'url' | 'number' | 'title' | 'kind'>;
  className?: string;
}) {
  const Icon = link.kind === 'pull_request' ? GitPullRequest : CircleDot;
  return (
    <a
      href={link.url}
      target="_blank"
      rel="noreferrer"
      className={`inline-flex min-w-0 items-baseline gap-1.5 text-blue hover:underline ${className}`}
      title={`Open ${link.kind === 'pull_request' ? 'pull request' : 'issue'} #${link.number} on the git provider`}
    >
      <Icon size={13} aria-hidden="true" className="mt-[3px] shrink-0 self-start" />
      <span className="shrink-0 font-mono">{`#${link.number}`}</span>
      <span className="min-w-0 [overflow-wrap:anywhere]">{link.title}</span>
      <ArrowUpRight size={12} aria-hidden="true" className="mt-[3px] shrink-0 self-start" />
    </a>
  );
}

const VIEWS = ['mine', 'all'] as const;

export function ReviewsCard({
  project,
  repos,
  initialView = 'mine',
}: {
  project: Project;
  repos: readonly Repo[];
  initialView?: (typeof VIEWS)[number];
}) {
  const qc = useQueryClient();
  const expert = useKitMode() !== 'simple';
  const hosted = expert && repos.some((r) => r.role !== 'reference' && r.remote);
  const ops = useHostOps(project.id, hosted);
  const [picked, setPicked] = useState(initialView);
  // "All" is there once the provider lists something, refused when only the right is missing.
  const known = hosted && REVIEW_KINDS.some((k) => offerOf(ops.data, `${k}.list`) !== 'no');
  const refused = known && offeredKinds(ops.data).length === 0;
  const switchable = hosted && (known || !!ops.error);
  const view = switchable && !refused ? picked : 'mine';
  const optedIn = repos.some((r) => r.integration === 'pull_request' || r.issue_sync);
  const links = useGitLinks(project.id);
  const full = (links.data?.length ?? 0) >= RECENT_LINKS;
  const openLinks = useOpenLinks(project.id, full);
  // Pull requests and issues name finished tasks too.
  const tasks = useBoardTasks(project.id, { older: true });
  const comments = useQuery({
    queryKey: commentsKey(project.id),
    enabled: (links.data?.length ?? 0) > 0,
    queryFn: async () =>
      (
        (await api.ops.listActivity({ query: { project: project.id, type: 'git.comment', limit: 200 } as never })) as {
          items: ActivityEvent[];
        }
      ).items,
  });
  // A run's pull request is a `run.*` event (refreshes runs and tasks, not `git`).
  useEventListener((e) => {
    if (e.type === 'run.pr_opened') {
      void qc.invalidateQueries({ queryKey: ['git', 'links', project.id] });
    }
  });
  const sync = useMutation({
    mutationFn: () => api.ops.syncGitLinks({ params: { id: project.id } }) as Promise<GitSyncReport>,
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['git', 'links', project.id] });
      void qc.invalidateQueries({ queryKey: commentsKey(project.id) });
    },
  });
  const recent = links.data ?? [];
  const listed = new Set(recent.map((l) => l.id));
  const all = [...recent, ...(full ? (openLinks.data ?? []) : []).filter((l) => !listed.has(l.id))];
  if (!optedIn && all.length === 0 && !known) return null;
  const prs = all.filter((l) => l.kind === 'pull_request');
  const open = prs.filter((l) => l.state === 'open');
  const finished = prs.filter((l) => l.state !== 'open');
  const issues = all.filter((l) => l.kind === 'issue');
  const byId = new Map((tasks.data ?? []).map((t) => [t.id, t]));
  const repoName = new Map(repos.map((r) => [r.id, r.name]));
  const events = comments.data ?? [];
  const row = (l: GitLink) => (
    <LinkRow
      key={l.id}
      link={l}
      project={project}
      repo={repoName.get(l.repo_id) ?? '?'}
      tasks={byId}
      comments={linkComments(events, l.id)}
    />
  );
  return (
    <Card>
      <CardHeader
        title={
          <span className="flex items-center gap-2">
            <GitPullRequest size={14} aria-hidden="true" />
            Pull requests and issues
          </span>
        }
        right={
          view === 'all' ? null : (
            <Button disabled={sync.isPending} onClick={() => sync.mutate()}>
              <RefreshCw size={13} aria-hidden="true" className={sync.isPending ? 'animate-spin' : ''} />
              Sync now
            </Button>
          )
        }
      />
      <div className="flex min-w-0 flex-col gap-3 px-4 py-3" aria-label="Review">
        {switchable ? (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Segmented
              label="Which pull requests and issues"
              value={view}
              options={VIEWS}
              labels={{ mine: 'From VibeMachine', all: 'All' }}
              {...(refused ? { unavailable: { all: 'You may not list them (permission integrations.ops_read)' } } : {})}
              onChange={setPicked}
            />
            {refused ? (
              <span className="text-[12px] text-tx3">
                You may not list all of them here (permission integrations.ops_read).
              </span>
            ) : null}
          </div>
        ) : null}
        {view === 'all' ? (
          ops.data ? (
            <AllReviews project={project} repos={repos} ops={ops.data} tasks={tasks.data ?? []} links={all} />
          ) : (
            <LoadError
              what="the operations of the git provider"
              error={ops.error}
              onRetry={() => void ops.refetch()}
              retrying={ops.isFetching}
            />
          )
        ) : (
          <>
            <p className="text-[12px] text-tx3">
              Review and merge on the git provider: comments come back to the tasks as notes, requested changes send
              them back to ready, a merge marks them done.
            </p>
            {sync.data ? (
              <p role="status" className={`text-[12px] ${sync.data.errors.length ? 'text-yellow' : 'text-green'}`}>
                {syncReportText(sync.data)}
                {sync.data.errors.length ? ` Problems: ${sync.data.errors.join('; ')}` : ''}
              </p>
            ) : null}
            {sync.error ? <ErrorLine className="text-[12px]">{errorMessage(sync.error)}</ErrorLine> : null}
            {links.error ? (
              <QueryLoadError what="the links" q={links} />
            ) : !links.data ? (
              <Note>Loading…</Note>
            ) : (
              <>
                <section aria-label="Open pull requests" className="flex flex-col gap-2">
                  <h3 className="text-[12px] font-semibold text-tx2">
                    {full && !openLinks.data ? 'Open pull requests' : `Open pull requests · ${open.length}`}
                  </h3>
                  {full && openLinks.error ? (
                    <LoadError
                      what="all open pull requests"
                      error={openLinks.error}
                      onRetry={() => void openLinks.refetch()}
                      retrying={openLinks.isFetching}
                    />
                  ) : null}
                  {open.length ? (
                    <ul className="flex flex-col divide-y divide-bd rounded-md border border-bd">{open.map(row)}</ul>
                  ) : full && !openLinks.data ? (
                    openLinks.error ? null : (
                      <Note>Loading…</Note>
                    )
                  ) : (
                    <p className="text-[13px] text-tx3">
                      No open pull request. Runs of repos with integration “pull request” open one when they finish.
                    </p>
                  )}
                </section>
                {issues.length ? (
                  <section aria-label="Synced issues" className="flex flex-col gap-2">
                    <h3 className="text-[12px] font-semibold text-tx2">{`Synced issues · ${issues.length}`}</h3>
                    <ul className="flex flex-col divide-y divide-bd rounded-md border border-bd">{issues.map(row)}</ul>
                  </section>
                ) : null}
                {finished.length ? (
                  <details className="flex flex-col gap-2">
                    <summary className="cursor-pointer text-[12px] font-semibold text-tx2 select-none">
                      {`Merged and closed pull requests · ${finished.length}`}
                    </summary>
                    <ul className="mt-2 flex flex-col divide-y divide-bd rounded-md border border-bd">
                      {finished.map(row)}
                    </ul>
                  </details>
                ) : null}
                {full ? (
                  <p className="text-[12px] text-tx3">
                    {`Listed are the open ones and the newest ${RECENT_LINKS} of all.`}
                  </p>
                ) : null}
              </>
            )}
          </>
        )}
      </div>
    </Card>
  );
}

function LinkRow({
  link: l,
  project,
  repo,
  tasks,
  comments,
}: {
  link: GitLink;
  project: Project;
  repo: string;
  tasks: ReadonlyMap<string, BoardTask>;
  comments: readonly GitComment[];
}) {
  const run = l.run_id ? runHref(project, l.run_id) : null;
  return (
    <li className="flex min-w-0 flex-col gap-1.5 px-3 py-2.5" data-testid="git-link" data-state={l.state}>
      <div className="flex min-w-0 flex-wrap items-start gap-x-2 gap-y-1">
        <GitLinkAnchor link={l} className="min-w-0 flex-1 text-[13px] font-semibold" />
        <GitLinkState link={l} />
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-tx3">
        <span className="font-semibold text-tx2">{repo}</span>
        {l.head && l.base ? (
          <span className="min-w-0 font-mono [overflow-wrap:anywhere]">{`${l.head} → ${l.base}`}</span>
        ) : null}
        {run && l.run_id ? (
          <Link to={run} className="font-mono text-blue hover:underline">
            {shortRun(l.run_id)}
          </Link>
        ) : null}
        <span title={fullTime(l.updated_at)}>{`updated ${ago(l.updated_at)}`}</span>
      </div>
      {l.kind === 'issue' && l.intake && l.intake !== 'task' ? (
        <p
          className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-[12px] text-tx3"
          data-testid="issue-intake"
        >
          <Pill tone={INTAKE_PILL[l.intake].tone}>{INTAKE_PILL[l.intake].label}</Pill>
          {l.intake_reason ? <span className="min-w-0 [overflow-wrap:anywhere]">{l.intake_reason}</span> : null}
        </p>
      ) : null}
      {l.task_ids.length ? (
        <ul className="flex min-w-0 flex-wrap gap-x-3 gap-y-1 text-[12px]" aria-label="Tasks">
          {l.task_ids.map((id) => {
            const t = tasks.get(id);
            return (
              <li key={id} className="min-w-0">
                {t ? (
                  <Link
                    to={`/projects/${encodeURIComponent(project.slug)}/board?task=${encodeURIComponent(t.key)}`}
                    className="inline-flex min-w-0 items-baseline gap-1.5 hover:underline"
                  >
                    <span className="shrink-0 font-mono text-blue">{t.key}</span>
                    <span className="min-w-0 text-tx2 [overflow-wrap:anywhere]">{t.title}</span>
                    <span className="shrink-0 text-tx3">{`· ${t.status.replace('_', ' ')}`}</span>
                  </Link>
                ) : (
                  <span className="font-mono text-tx3">{id}</span>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {comments.length ? (
        <ul className="flex flex-col gap-1 border-l-2 border-bd pl-2.5" aria-label="Latest comments">
          {comments.map((c) => (
            <li key={c.id} className="min-w-0 text-[12px]">
              <span className="font-semibold text-tx">{c.author || 'someone'}</span>
              {c.review_state ? (
                <span className="ml-1.5">
                  <Pill tone={c.review_state.toUpperCase() === 'REQUEST_CHANGES' ? 'yellow' : 'tx2'}>
                    {c.review_state.toLowerCase().replace(/_/g, ' ')}
                  </Pill>
                </span>
              ) : null}
              {c.path ? <span className="ml-1.5 font-mono text-tx3 [overflow-wrap:anywhere]">{c.path}</span> : null}
              <span className="ml-1.5 text-tx3" title={fullTime(c.ts)}>
                {ago(c.ts)}
              </span>
              <p className="line-clamp-3 whitespace-pre-wrap text-tx2 [overflow-wrap:anywhere]">{c.body}</p>
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}
