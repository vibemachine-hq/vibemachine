/**
 * Right column of a workshop's Chat tab (VM-712, DESIGN `Workshop`): `RunbookCard`s (Run now, schedule or "on demand",
 * ask | auto when scheduled, last run once it ran), the attached repos (fetched at the start of every chat, SPEC §17.34 — with the
 * head and time of the newest fetch from `run.repos_fetched`, VM-772; the newest chat's start when none is recorded)
 * and, exported for the page to place, the newest chat summaries.
 */
import { useQuery } from '@tanstack/react-query';
import type { ActivityEvent, Memory, Project, Repo, Run, Runbook, Schedule } from '@vibem/shared';
import { GitBranch, Plus } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { api } from '../../lib/api.js';
import { ago, fullTime } from '../../ui/format.js';
import { Card, Note, QueryLoadError, Pill } from '../../ui/kit.js';
import { OnDemand, useKitMode } from '../../ui/simple.js';
import { inTrash } from '../ProjectTrash.js';
import { reposKey } from '../repos/ReposPage.js';
import { latestFetches, reposFetchedOf, type RepoFetchInfo, type ReposFetched } from './wake.js';
import {
  RunbookLastRun,
  RunbookPolicy,
  triggerText,
  RunbookRunNow,
  runbookSchedules,
  scheduleSummary,
  useProjectSchedules,
  useRunbookList,
} from './RunbooksPage.js';

export const chatSummariesKey = (projectId: string) => ['memory', 'workshop-summaries', projectId] as const;

/** Repos a workshop attached: every repo but the workspace (path "."). */
export function attachedRepos(repos: readonly Repo[]): Repo[] {
  return repos.filter((r) => r.path !== '.' && r.path !== '');
}

/** "github.com/…/universal-android-debloater" — host and last path segment of a remote; provider refs stay as they are. */
export function shortRemote(remote: string): string {
  const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)[/:](.+?)(?:\.git)?\/?$/i.exec(remote.trim());
  if (!m) return remote;
  const parts = m[2]!.split('/').filter(Boolean);
  if (parts.length <= 1) return `${m[1]}/${parts.join('')}`;
  return `${m[1]}/${parts.length > 2 ? '…/' : `${parts[0]}/`}${parts[parts.length - 1]}`;
}

export function WorkshopSide({ project }: { project: Project }) {
  return (
    <aside aria-label="Workshop" className="flex min-w-0 flex-col gap-3">
      <RunbooksSection project={project} />
      <ReposSection project={project} />
    </aside>
  );
}

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <Card className="min-w-0">
      <section aria-label={title} className="flex min-w-0 flex-col text-[13px]">
        <div className="flex min-h-10 items-center gap-2 border-b border-bd px-3.5 py-2">
          <h2 className="text-[13px] font-semibold">{title}</h2>
          <span className="ml-auto" />
          {action}
        </div>
        {children}
      </section>
    </Card>
  );
}

const LINK = 'text-[12px] text-blue hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center';

function RunbooksSection({ project }: { project: Project }) {
  const list = useRunbookList(project.id);
  const schedules = useProjectSchedules(project.id);
  const base = `/projects/${encodeURIComponent(project.slug)}`;
  const items = list.data ?? [];
  return (
    <Section
      title="Runbooks"
      action={
        inTrash(project) ? null : (
          <Link to={`${base}/runbooks`} className={`${LINK} inline-flex items-center gap-1`}>
            {items.length ? null : <Plus size={12} aria-hidden="true" />}
            {items.length ? 'Manage' : 'Add'}
          </Link>
        )
      }
    >
      {list.error ? (
        <QueryLoadError what="the runbooks" q={list} />
      ) : list.isPending ? (
        <Note>Loading…</Note>
      ) : items.length === 0 ? (
        <p className="px-3.5 py-3 text-[12px] text-tx3">
          None yet. Ask the agent in a chat to save what it did as a runbook.
        </p>
      ) : (
        <ul className="flex flex-col">
          {items.map((rb) => (
            <SideRunbook
              key={rb.id}
              project={project}
              runbook={rb}
              schedules={runbookSchedules(schedules.data, rb.id)}
            />
          ))}
        </ul>
      )}
    </Section>
  );
}

function SideRunbook({
  project,
  runbook: rb,
  schedules,
}: {
  project: Project;
  runbook: Runbook;
  schedules: Schedule[];
}) {
  // Simple mode (VM-2204): the ask-first / auto switch and the last run live on the Runbooks page (Manage).
  const simple = useKitMode() === 'simple';
  return (
    <li
      aria-label={`Runbook ${rb.name}`}
      className="flex min-w-0 flex-col gap-1.5 border-b border-bd px-3.5 py-2.5 last:border-b-0"
    >
      <div className="flex min-w-0 items-start gap-2">
        <span className="min-w-0 flex-1 font-[600] break-words">{rb.name}</span>
        <RunbookRunNow project={project} runbook={rb} />
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-tx3">
        <span className="min-w-0 break-words">
          {[
            ...schedules.map((s) => scheduleSummary(s, schedules)),
            ...(rb.trigger ? [triggerText(rb.trigger)] : []),
          ].join(' · ') || 'on demand'}
        </span>
        {(schedules.length || rb.trigger) && !simple ? (
          <span className="ml-auto">
            <RunbookPolicy project={project} runbook={rb} />
          </span>
        ) : null}
      </div>
      {simple || !rb.last_run_id ? null : (
        <div className="text-[12px] text-tx3">
          last run <RunbookLastRun project={project} runbook={rb} />
        </div>
      )}
    </li>
  );
}

function ReposSection({ project }: { project: Project }) {
  const repos = useQuery({
    queryKey: reposKey(project.id),
    queryFn: async () =>
      (await api.ops.listRepos({ params: { id: project.id }, query: { limit: 100 } as never })).items as Repo[],
  });
  const lastChat = useQuery({
    queryKey: ['projects', project.id, 'chats', 'newest'],
    queryFn: async () =>
      ((await api.ops.listRuns({ query: { project: project.id, mode: 'chat', limit: 1 } })).items as Run[])[0] ?? null,
  });
  // The real fetch of each repo (VM-772: `run.repos_fetched`), else the newest chat's start (masters before it).
  const fetches = useQuery({
    queryKey: ['activity', 'repos-fetched', 'project', project.id],
    queryFn: async () =>
      (await api.ops.listActivity({ query: { project: project.id, type: 'run.repos_fetched', limit: 20 } }))
        .items as ActivityEvent[],
  });
  const latest = latestFetches((fetches.data ?? []).map(reposFetchedOf).filter((w): w is ReposFetched => w !== null));
  const attached = attachedRepos(repos.data ?? []);
  const chatStart = lastChat.data ? (lastChat.data.started_at ?? lastChat.data.created_at) : null;
  // Simple mode (VM-2204): the path and read-only only; no remote URL, branch or fetch line.
  const simple = useKitMode() === 'simple';
  return (
    <Section
      title="Attached repos"
      action={
        inTrash(project) ? null : (
          <Link to={`/projects/${encodeURIComponent(project.slug)}/settings?section=repos`} className={LINK}>
            {attached.length ? 'Manage' : 'Attach'}
          </Link>
        )
      }
    >
      {repos.error ? (
        <QueryLoadError what="the repositories" q={repos} />
      ) : repos.isPending ? (
        <Note>Loading…</Note>
      ) : attached.length === 0 ? (
        <p className="px-3.5 py-3 text-[12px] text-tx3">
          None. Attach a git repo (an upstream tool, your scripts) and every chat starts with its current code.
        </p>
      ) : (
        <ul className="flex flex-col">
          {attached.map((r) => (
            <li
              key={r.id}
              aria-label={`Repo ${r.name}`}
              className="flex min-w-0 flex-col gap-0.5 border-b border-bd px-3.5 py-2.5 last:border-b-0"
            >
              <span className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-tx" title={r.path}>
                  {r.path}
                </span>
                {r.role === 'reference' || r.readonly ? <Pill tone="gray">read-only</Pill> : null}
              </span>
              {simple ? null : (
                <>
                  <span className="min-w-0 truncate text-[12px] text-tx3" title={r.remote}>
                    {shortRemote(r.remote)}
                  </span>
                  <RepoFetchLine repo={r} known={latest.get(r.name)} chatStart={chatStart} />
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/** Branch, head and when it was fetched (VM-772); without a recorded fetch, the newest chat's start. */
function RepoFetchLine({
  repo: r,
  known,
  chatStart,
}: {
  repo: Repo;
  known: { ts: string; fetch: RepoFetchInfo } | undefined;
  chatStart: string | null;
}) {
  const at = known?.ts ?? chatStart;
  const head = known?.fetch.after?.slice(0, 7);
  const fresh = known?.fetch.new_commits;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-1 text-[12px] text-tx3" data-testid="repo-fetch">
      <GitBranch size={12} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0 truncate font-mono">{known?.fetch.branch || r.default_branch}</span>
      {head ? <span className="shrink-0 font-mono">{`→ ${head}`}</span> : null}
      <span aria-hidden="true">·</span>
      <span className="shrink-0" title={at ? fullTime(at) : undefined}>
        {at ? `fetched ${ago(at)}` : 'fetched when a chat starts'}
      </span>
      {fresh ? <span className="shrink-0 text-green">{`· ${fresh} new`}</span> : null}
    </span>
  );
}

export function SummariesSection({ project }: { project: Project }) {
  const q = useQuery({
    queryKey: chatSummariesKey(project.id),
    queryFn: async () =>
      (
        (await api.ops.listMemory({
          params: { id: project.id },
          query: { kind: 'run_summary', tag: 'chat', limit: 3 } as never,
        })) as { items: Memory[] }
      ).items,
    staleTime: 30_000,
  });
  const items = q.data ?? [];
  return (
    <Section
      title="Memory · chat summaries"
      action={
        <Link to={`/projects/${encodeURIComponent(project.slug)}/memory?kind=run_summary`} className={LINK}>
          All
        </Link>
      }
    >
      {q.error ? (
        <QueryLoadError what="the chat summaries" q={q} />
      ) : q.isPending ? (
        <Note>Loading…</Note>
      ) : items.length === 0 ? (
        <p className="px-3.5 py-3 text-[12px] text-tx3">Each chat leaves a short summary here when it ends.</p>
      ) : (
        // Simple mode (VM-2204): on demand; the newest repeats the "Where we left off" strip.
        <SummariesFold>
          <ul className="flex flex-col">
            {items.map((m) => (
              <li key={m.id} className="flex min-w-0 flex-col gap-0.5 border-b border-bd px-3.5 py-2.5 last:border-b-0">
                <span className="flex min-w-0 items-baseline gap-2">
                  <span className="min-w-0 flex-1 truncate font-[600]" title={m.title}>
                    {m.title.replace(/^chat:\s*/i, '')}
                  </span>
                  <span className="shrink-0 text-[12px] text-tx3" title={fullTime(m.created_at)}>
                    {ago(m.created_at)}
                  </span>
                </span>
                <p className="line-clamp-2 min-w-0 text-[12px] break-words text-tx2">{m.body}</p>
              </li>
            ))}
          </ul>
        </SummariesFold>
      )}
    </Section>
  );
}

/** The summaries list: in simple mode a closed fold (VM-2204), in expert mode as it is. */
function SummariesFold({ children }: { children: ReactNode }) {
  return (
    <OnDemand label="Show the recent summaries" className="px-3.5 py-1">
      {children}
    </OnDemand>
  );
}
