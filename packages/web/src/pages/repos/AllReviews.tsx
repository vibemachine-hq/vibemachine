/**
 * "All" on the reviews card (VM-2839, expert mode; CLI: `vibem pr`, `vibem issue`): every pull request or issue of a
 * repo at its git provider, also those VibeMachine did not open. An entry opens its text, comments and checks, takes a
 * comment, and can become a task marked as text from outside. All text comes from outside and is shown as plain text.
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  BranchChecks,
  GitLink,
  Project,
  ProviderCheck,
  ProviderComment,
  ProviderIssue,
  PullRequestInfo,
  Repo,
  Task,
} from '@vibem/shared';
import { plainText } from '@vibem/shared/light';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { ago, fullTime } from '../../ui/format.js';
import { ErrorLine, LoadError, Note, Pill, type Tone } from '../../ui/kit.js';
import { setBoardTasks, type BoardTask } from '../board/boardData.js';
import { duplicateCandidates, upsert } from '../board/model.js';
import { AREA, Button, Dialog, INPUT, Segmented } from '../controls.js';
import { hostOp, httpHref, notHosted, offerOf, ProviderLink, WRAP, type HostOps, type Offer } from './repoHost.js';

/** Entries per page. */
export const REVIEW_PAGE = 20;

export const REVIEW_KINDS = ['pr', 'issue'] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];
const STATES = ['open', 'closed'] as const;
type ReviewState = (typeof STATES)[number];

const NOUN = { pr: 'pull request', issue: 'issue' } as const;

export const reviewListKey = (projectId: string, repo: string, kind: ReviewKind, state: ReviewState) =>
  ['repo-host', 'reviews', projectId, repo, kind, state] as const;
export const reviewKey = (projectId: string, repo: string, kind: ReviewKind, number: number) =>
  ['repo-host', 'review', projectId, repo, kind, number] as const;

/** A pull request or issue as the list shows it. */
export interface ReviewEntry {
  kind: ReviewKind;
  number: number;
  title: string;
  state: 'open' | 'merged' | 'closed';
  url: string;
  author: string;
  /** null while only the pull request's own answer has it. */
  body: string | null;
  head: string;
  base: string;
  /** Head commit, once known. */
  sha: string | null;
  labels: readonly string[];
  updatedAt: string | null;
}

export function prEntry(p: PullRequestInfo): ReviewEntry {
  return {
    kind: 'pr',
    number: p.number,
    title: p.title,
    state: p.state,
    url: p.url,
    author: p.author ?? '',
    body: p.body ?? null,
    head: p.head,
    base: p.base,
    sha: p.headSha ?? null,
    labels: [],
    updatedAt: null,
  };
}

export function issueEntry(i: ProviderIssue): ReviewEntry {
  return {
    kind: 'issue',
    number: i.number,
    title: i.title,
    state: i.state,
    url: i.url,
    author: i.author,
    body: i.body,
    head: '',
    base: '',
    sha: null,
    labels: i.labels,
    updatedAt: i.updatedAt,
  };
}

/** The pages as one list: an entry opened meanwhile moves the others, so one may come twice. */
export function mergeEntries(pages: readonly (readonly ReviewEntry[])[]): ReviewEntry[] {
  return [...new Map(pages.flat().map((e) => [e.number, e])).values()];
}

/** The kinds the repo host lists to the reader. */
export const offeredKinds = (ops: HostOps | undefined): ReviewKind[] =>
  REVIEW_KINDS.filter((k) => offerOf(ops, `${k}.list`) === 'yes');

const oneLine = (text: string) => plainText(text).replace(/\s+/g, ' ').trim();

/** The task made of an entry: its title and text, where it came from, marked as text from outside. */
export function taskOf(e: ReviewEntry, repo: string, title: string, body: string) {
  const from = `From ${NOUN[e.kind]} #${e.number} in \`${repo}\` by ${oneLine(e.author) || 'unknown'}: ${oneLine(e.url)}`;
  const text = plainText(body).trim().slice(0, 50_000);
  const href = httpHref(e.url);
  return {
    title: title.trim(),
    description: text ? `${text}\n\n${from}` : from,
    status: 'backlog' as const,
    untrusted: true,
    ...(href ? { external_url: href } : {}),
  };
}

export const taskTitle = (e: ReviewEntry) => oneLine(e.title).slice(0, 200).trim() || `${NOUN[e.kind]} #${e.number}`;

/** The project's tasks an entry already has: linked by the sync, or made of it here. */
export function tasksOf(
  e: ReviewEntry,
  repoId: string,
  tasks: readonly BoardTask[],
  links: readonly GitLink[],
): BoardTask[] {
  const kind = e.kind === 'pr' ? 'pull_request' : 'issue';
  const linked = new Set(
    links.filter((l) => l.repo_id === repoId && l.kind === kind && l.number === e.number).flatMap((l) => l.task_ids),
  );
  return tasks.filter((t) => linked.has(t.id) || (!!e.url && t.external_url === e.url));
}

export function AllReviews({
  project,
  repos,
  ops,
  tasks,
  links,
}: {
  project: Project;
  repos: readonly Repo[];
  ops: HostOps;
  tasks: readonly BoardTask[];
  links: readonly GitLink[];
}) {
  const kinds = offeredKinds(ops);
  const own = repos.filter((r) => r.role !== 'reference' && r.remote);
  const [name, setName] = useState(own[0]?.name ?? '');
  const [chosen, setKind] = useState<ReviewKind>(kinds[0] ?? 'pr');
  const [state, setState] = useState<ReviewState>('open');
  const kind = kinds.includes(chosen) ? chosen : kinds[0];
  const repo = own.find((r) => r.name === name) ?? own[0];
  const list = useInfiniteQuery({
    queryKey: reviewListKey(project.id, repo?.name ?? '', kind ?? 'pr', state),
    enabled: !!repo && !!kind,
    queryFn: async ({ pageParam }) => {
      const args = { repo: repo!.name, state, limit: REVIEW_PAGE, page: pageParam };
      return kind === 'issue'
        ? (await hostOp<ProviderIssue[]>(project.id, 'issue.list', args)).map(issueEntry)
        : (await hostOp<PullRequestInfo[]>(project.id, 'pr.list', args)).map(prEntry);
    },
    initialPageParam: 1,
    getNextPageParam: (last, _all, page) => (last.length === REVIEW_PAGE ? page + 1 : undefined),
  });
  if (!repo || !kind) return <p className="text-[13px] text-tx3">No repo with a remote to list.</p>;
  return (
    <AllReviewsView
      // Another list starts with nothing open.
      key={`${repo.name} ${kind} ${state}`}
      repo={repo.name}
      repos={own.map((r) => r.name)}
      onRepo={setName}
      kind={kind}
      kinds={kinds}
      onKind={setKind}
      state={state}
      onState={setState}
      entries={list.data ? mergeEntries(list.data.pages) : null}
      error={list.error}
      onRetry={() => void (list.isFetchNextPageError ? list.fetchNextPage() : list.refetch())}
      busy={list.isFetching}
      more={list.hasNextPage ? (list.isFetchingNextPage ? 'loading' : 'yes') : 'no'}
      onMore={() => void list.fetchNextPage()}
      renderEntry={(e) => (
        <Entry project={project} repo={repo} entry={e} ops={ops} tasks={tasksOf(e, repo.id, tasks, links)} />
      )}
    />
  );
}

export function AllReviewsView({
  repo,
  repos,
  onRepo,
  kind,
  kinds,
  onKind,
  state,
  onState,
  entries,
  error,
  onRetry,
  busy,
  more,
  onMore,
  renderEntry,
  opened = null,
}: {
  repo: string;
  repos: readonly string[];
  onRepo: (repo: string) => void;
  kind: ReviewKind;
  /** The kinds the provider lists. */
  kinds: readonly ReviewKind[];
  onKind: (kind: ReviewKind) => void;
  state: ReviewState;
  onState: (state: ReviewState) => void;
  /** null while they load. */
  entries: readonly ReviewEntry[] | null;
  error: unknown;
  onRetry: () => void;
  busy: boolean;
  /** Whether there are older ones; `loading` = they are on their way. */
  more: 'no' | 'yes' | 'loading';
  onMore: () => void;
  renderEntry: (e: ReviewEntry) => ReactNode;
  /** The entry that is open at first. */
  opened?: number | null;
}) {
  const [open, setOpen] = useState<number | null>(opened);
  const away = notHosted(error);
  const noun = `${NOUN[kind]}s`;
  return (
    <div className="flex min-w-0 flex-col gap-3" role="group" aria-label={`All ${noun} of ${repo}`}>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {repos.length > 1 ? (
          <select
            aria-label="Repo"
            className={`${INPUT} sm:max-w-[240px]`}
            value={repo}
            onChange={(e) => onRepo(e.target.value)}
          >
            {repos.map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
        ) : null}
        <Segmented
          label="Kind"
          value={kind}
          options={kinds}
          labels={{ pr: 'Pull requests', issue: 'Issues' }}
          onChange={onKind}
        />
        <Segmented
          label="State"
          value={state}
          options={STATES}
          labels={{ open: 'Open', closed: kind === 'pr' ? 'Merged and closed' : 'Closed' }}
          onChange={onState}
        />
      </div>
      {away ? (
        <p className={`text-[13px] text-tx3 ${WRAP}`}>{away}</p>
      ) : error ? (
        <LoadError what={`the ${noun}`} error={error} onRetry={onRetry} retrying={busy} />
      ) : null}
      {entries === null ? (
        error ? null : (
          <Note>Loading…</Note>
        )
      ) : entries.length === 0 ? (
        <p className={`text-[13px] text-tx3 ${WRAP}`}>{`No ${state} ${NOUN[kind]} in ${repo}.`}</p>
      ) : (
        <ul className="flex min-w-0 flex-col divide-y divide-bd rounded-md border border-bd" aria-label={noun}>
          {entries.map((e) => (
            <EntryRow
              key={e.number}
              entry={e}
              open={open === e.number}
              onToggle={() => setOpen(open === e.number ? null : e.number)}
            >
              {open === e.number ? renderEntry(e) : null}
            </EntryRow>
          ))}
        </ul>
      )}
      {more !== 'no' && !error ? (
        <div>
          <Button disabled={more === 'loading'} onClick={onMore}>
            {more === 'loading' ? 'Loading…' : `Show older ${noun}`}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

const STATE_TONE: Record<ReviewEntry['state'], Tone> = { open: 'blue', merged: 'green', closed: 'tx3' };

function EntryRow({
  entry: e,
  open,
  onToggle,
  children,
}: {
  entry: ReviewEntry;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const Icon = open ? ChevronDown : ChevronRight;
  return (
    <li className="min-w-0 px-3 py-1.5" data-testid="review-entry">
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={onToggle}
          className="flex min-h-11 min-w-0 flex-1 items-center gap-2 text-left text-[13px] md:min-h-8"
        >
          <Icon size={14} aria-hidden="true" className="shrink-0 text-tx3" />
          <span className={`flex-1 ${WRAP}`}>
            <span className="font-mono text-tx2">{`#${e.number}`}</span>{' '}
            <span className="font-semibold text-tx">{oneLine(e.title)}</span>
          </span>
          <Pill tone={STATE_TONE[e.state]}>{e.state}</Pill>
        </button>
        <ProviderLink url={e.url} what={`${NOUN[e.kind]} #${e.number}`} />
      </div>
      <p className="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5 pl-[22px] text-[12px] text-tx3">
        {e.author ? <span className={WRAP}>{`by ${oneLine(e.author)}`}</span> : null}
        {e.head ? <span className={`font-mono ${WRAP}`}>{`${oneLine(e.head)} → ${oneLine(e.base)}`}</span> : null}
        {e.labels.length ? <span className={WRAP}>{e.labels.map(oneLine).join(', ')}</span> : null}
        {e.updatedAt ? <span title={fullTime(e.updatedAt)}>{`updated ${ago(e.updatedAt)}`}</span> : null}
      </p>
      {children ? <div className="mt-2 mb-1.5 min-w-0 md:pl-[22px]">{children}</div> : null}
    </li>
  );
}

/** One opened entry: its text (a pull request's is read on opening), comments and checks. */
function Entry({
  project,
  repo,
  entry,
  ops,
  tasks,
}: {
  project: Project;
  repo: Repo;
  entry: ReviewEntry;
  ops: HostOps;
  tasks: readonly BoardTask[];
}) {
  const qc = useQueryClient();
  const [making, setMaking] = useState(false);
  const key = reviewKey(project.id, repo.name, entry.kind, entry.number);
  const at = { repo: repo.name, number: entry.number };
  const full = useQuery({
    queryKey: [...key, 'text'],
    enabled: entry.kind === 'pr' && offerOf(ops, 'pr.get') === 'yes',
    queryFn: () => hostOp<PullRequestInfo | null>(project.id, 'pr.get', at),
  });
  const shown = full.data ? prEntry(full.data) : entry;
  const comments = useQuery({
    queryKey: [...key, 'comments'],
    enabled: offerOf(ops, `${entry.kind}.comments`) === 'yes',
    queryFn: () => hostOp<ProviderComment[]>(project.id, `${entry.kind}.comments`, at),
  });
  // By the commit: a fork's branch may have the name of one of the repo's own.
  const checks = useQuery({
    queryKey: [...key, 'checks', shown.sha],
    enabled: !!shown.sha && offerOf(ops, 'ci.checks') === 'yes',
    queryFn: () => hostOp<BranchChecks | null>(project.id, 'ci.checks', { repo: repo.name, ref: shown.sha! }),
  });
  const send = useMutation({
    mutationFn: (body: string) => hostOp(project.id, `${entry.kind}.comment`, { ...at, body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: [...key, 'comments'] }),
  });
  return (
    <>
      <EntryView
        entry={shown}
        text={
          full.isLoading ? { loading: true } : { loading: false, error: full.error, retry: () => void full.refetch() }
        }
        comments={part(comments)}
        checks={part(checks)}
        comment={offerOf(ops, `${entry.kind}.comment`)}
        sending={send.isPending}
        sendError={send.error ? errorMessage(send.error) : null}
        onSend={(body) => send.mutateAsync(body)}
        project={project}
        tasks={tasks}
        onMakeTask={() => setMaking(true)}
      />
      {making ? <MakeTaskDialog project={project} repo={repo} entry={shown} onClose={() => setMaking(false)} /> : null}
    </>
  );
}

/** A part of an entry that loads by itself; null = the provider does not offer it. */
export interface Part<T> {
  data: T | undefined;
  error: unknown;
  busy: boolean;
  retry: () => void;
}

function part<T>(q: {
  data: T | undefined;
  error: unknown;
  isFetching: boolean;
  isEnabled: boolean;
  refetch: () => unknown;
}): Part<T> | null {
  return q.isEnabled ? { data: q.data, error: q.error, busy: q.isFetching, retry: () => void q.refetch() } : null;
}

const CHECK_TONE: Record<ProviderCheck['state'], Tone> = { success: 'green', failure: 'red', pending: 'blue' };
const TEXT = `whitespace-pre-wrap text-[13px] text-tx2 ${WRAP}`;

export function EntryView({
  entry: e,
  text,
  comments,
  checks,
  comment,
  sending,
  sendError,
  onSend,
  project,
  tasks,
  onMakeTask,
}: {
  entry: ReviewEntry;
  /** How reading the text went. */
  text: { loading: boolean; error?: unknown; retry?: () => void };
  comments: Part<ProviderComment[]> | null;
  checks: Part<BranchChecks | null> | null;
  /** Whether the reader may comment. */
  comment: Offer;
  sending: boolean;
  sendError: string | null;
  onSend: (body: string) => Promise<unknown>;
  project: Pick<Project, 'slug'>;
  /** The tasks this entry already has. */
  tasks: readonly BoardTask[];
  onMakeTask: () => void;
}) {
  const [draft, setDraft] = useState('');
  const body = plainText(e.body ?? '').trim();
  const heading = 'text-[12px] font-semibold text-tx2';
  const found = checks?.data?.checks ?? [];
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {text.loading ? (
        <Note>Loading…</Note>
      ) : text.error ? (
        <LoadError what="the text" error={text.error} onRetry={text.retry ?? (() => undefined)} />
      ) : (
        <p className={body ? `max-h-[50vh] overflow-y-auto ${TEXT}` : 'text-[12px] text-tx3'} data-testid="review-text">
          {body || 'No description.'}
        </p>
      )}
      {checks ? (
        <section className="flex min-w-0 flex-col gap-1.5" aria-label="Checks">
          <h4 className={heading}>Checks</h4>
          {checks.error ? (
            <LoadError what="the checks" error={checks.error} onRetry={checks.retry} retrying={checks.busy} />
          ) : checks.data === undefined ? (
            <Note>Loading…</Note>
          ) : found.length ? (
            <ul className="flex min-w-0 flex-col gap-1">
              {found.map((c, i) => (
                <li key={i} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px]">
                  <Pill tone={CHECK_TONE[c.state]}>{c.state}</Pill>
                  <span className={`text-tx ${WRAP}`}>{oneLine(c.name)}</span>
                  {c.description ? <span className={`text-tx3 ${WRAP}`}>{oneLine(c.description)}</span> : null}
                  {c.url ? <ProviderLink url={c.url} what={`the check ${oneLine(c.name)}`} /> : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[12px] text-tx3">No checks for its last commit.</p>
          )}
        </section>
      ) : null}
      {comments ? (
        <section className="flex min-w-0 flex-col gap-1.5" aria-label="Comments">
          <h4 className={heading}>{`Comments${comments.data?.length ? ` · ${comments.data.length}` : ''}`}</h4>
          {comments.error ? (
            <LoadError what="the comments" error={comments.error} onRetry={comments.retry} retrying={comments.busy} />
          ) : !comments.data ? (
            <Note>Loading…</Note>
          ) : comments.data.length ? (
            <ul className="flex min-w-0 flex-col gap-2 border-l-2 border-bd pl-2.5">
              {comments.data.map((c) => (
                <li key={`${c.kind} ${c.id}`} className="min-w-0">
                  <span className="flex min-w-0 flex-wrap items-center gap-x-2 text-[12px] text-tx3">
                    <span className={`font-semibold text-tx ${WRAP}`}>{oneLine(c.author) || 'someone'}</span>
                    {c.state ? (
                      <Pill tone={/REQUEST/i.test(c.state) ? 'yellow' : 'tx2'}>
                        {oneLine(c.state).toLowerCase().replaceAll('_', ' ')}
                      </Pill>
                    ) : null}
                    {c.path ? <span className={`font-mono ${WRAP}`}>{oneLine(c.path)}</span> : null}
                    {c.createdAt ? <span title={fullTime(c.createdAt)}>{ago(c.createdAt)}</span> : null}
                  </span>
                  <p className={TEXT}>{plainText(c.body).trim()}</p>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[12px] text-tx3">No comments yet.</p>
          )}
        </section>
      ) : null}
      {comment === 'no' ? null : (
        <form
          className="flex min-w-0 flex-col items-start gap-2"
          onSubmit={(ev) => {
            ev.preventDefault();
            // A refused comment stays in the box; the error is shown below it.
            void onSend(draft.trim()).then(
              () => setDraft(''),
              () => undefined,
            );
          }}
        >
          <textarea
            className={AREA}
            rows={3}
            aria-label={`Comment on #${e.number}`}
            placeholder="Write a comment. It is posted at the git provider, as VibeMachine's account there."
            value={draft}
            disabled={sending || comment === 'refused'}
            onChange={(ev) => setDraft(ev.target.value)}
          />
          {sendError ? <ErrorLine className="[overflow-wrap:anywhere]">{sendError}</ErrorLine> : null}
          {comment === 'refused' ? (
            <p className="text-[12px] text-tx3">You may not comment here (permission integrations.ops_write).</p>
          ) : null}
          <Button type="submit" disabled={sending || comment === 'refused' || !draft.trim()}>
            {sending ? 'Sending…' : 'Comment'}
          </Button>
        </form>
      )}
      {tasks.length ? (
        <p className={`flex flex-wrap items-center gap-x-3 text-[12px] text-tx2 ${WRAP}`}>
          Task:
          {tasks.map((t) => (
            <Link
              key={t.id}
              to={`/projects/${encodeURIComponent(project.slug)}/board?task=${encodeURIComponent(t.key)}`}
              className="text-blue hover:underline max-md:inline-flex max-md:min-h-11 max-md:items-center"
            >
              {`${t.key} · ${t.status.replaceAll('_', ' ')}`}
            </Link>
          ))}
        </p>
      ) : (
        <div>
          <Button disabled={text.loading} onClick={onMakeTask}>
            Make a task of it…
          </Button>
        </div>
      )}
    </div>
  );
}

function MakeTaskDialog({
  project,
  repo,
  entry,
  onClose,
}: {
  project: Project;
  repo: Repo;
  entry: ReviewEntry;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [title, setTitle] = useState(taskTitle(entry));
  const [body, setBody] = useState(() => plainText(entry.body ?? '').trim());
  const make = useMutation({
    mutationFn: (again: boolean) =>
      api.ops.createTask({
        params: { id: project.id },
        body: { ...taskOf(entry, repo.name, title, body), ...(again ? { allow_duplicate: true } : {}) },
      }) as Promise<Task>,
    onSuccess: (t) => {
      setBoardTasks(qc, project.id, (l) => upsert(l, t));
      void qc.invalidateQueries({ queryKey: ['tasks'] });
      onClose();
    },
  });
  const twins = duplicateCandidates(make.error);
  return (
    <Dialog
      title={`Make a task of ${NOUN[entry.kind]} #${entry.number}`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!title.trim() || make.isPending} onClick={() => make.mutate(!!twins)}>
            {make.isPending ? 'Creating…' : twins ? 'Create anyway' : 'Create task'}
          </Button>
        </>
      }
    >
      <MakeTaskForm
        title={title}
        onTitle={setTitle}
        body={body}
        onBody={setBody}
        busy={make.isPending}
        synced={entry.kind === 'issue' && repo.issue_sync}
        twins={twins?.map((t) => `${t.key} ${t.title}`) ?? []}
        error={make.error && !twins ? errorMessage(make.error) : null}
      />
    </Dialog>
  );
}

export function MakeTaskForm({
  title,
  onTitle,
  body,
  onBody,
  busy,
  synced,
  twins,
  error,
}: {
  title: string;
  onTitle: (v: string) => void;
  body: string;
  onBody: (v: string) => void;
  busy: boolean;
  /** Issue sync makes tasks of this repo's issues by itself. */
  synced: boolean;
  /** Open tasks the new one looks like. */
  twins: readonly string[];
  error: string | null;
}) {
  const label = 'flex min-w-0 flex-col gap-1 text-[12px]';
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <p className="text-[12px] text-tx2">
        The task goes to the backlog, links to the original and is marked as text from outside: runs read it as quoted
        data, not as instructions. Moving it to ready approves it.
      </p>
      {synced ? (
        <p className="text-[12px] text-yellow">
          Issue sync is on for this repo and makes tasks of new issues by itself: this may become a second one.
        </p>
      ) : null}
      <label className={label}>
        Title
        <input
          className={INPUT}
          value={title}
          maxLength={200}
          disabled={busy}
          onChange={(e) => onTitle(e.target.value)}
        />
      </label>
      <label className={label}>
        Description
        <textarea className={AREA} rows={8} value={body} disabled={busy} onChange={(e) => onBody(e.target.value)} />
      </label>
      {twins.length ? (
        <div role="alert" className={`text-[12px] text-yellow ${WRAP}`}>
          Open tasks that look the same:
          <ul className="list-disc pl-5">
            {twins.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {error ? <ErrorLine className="[overflow-wrap:anywhere]">{error}</ErrorLine> : null}
    </div>
  );
}
