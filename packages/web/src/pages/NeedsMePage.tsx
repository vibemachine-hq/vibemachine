/**
 * 'Needs me' (task VM-1752): every open owner action of every project in one queue — inbox questions, decisions,
 * approvals, assumptions, owner checks, health items and the chat requests that wait (plans, diffs, owner actions,
 * sign-ins) — most blocking first, each with what it blocks and its answer controls in place, in the Inbox's own card
 * (`inbox/ItemCard.tsx`).
 * *Accept all recommended* answers the safe kinds at once (never approvals, owner checks or chat requests). The Inbox
 * and the chats stay; each card opens its item there.
 */
import { needsMeKindLabel, type ChatRequest, type InboxItem, type NeedsMeItem } from '@vibem/shared';
import { aboutMinutes, hideMarkers } from '@vibem/shared/light';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CircleCheck, SlidersHorizontal, Sparkles } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { api, errorMessage } from '../lib/api.js';
import { ChatRequestCard } from '../transcript/ChatRequestCard.js';
import { InboxConfirmationBatch } from '../transcript/ConfirmationBatch.js';
import { RequestFrameless } from '../transcript/chatRequestParts.js';
import { Markdown } from '../transcript/markdown.js';
import { ENTITY_HIT, ENTITY_TRUNCATE, EntityLink } from '../ui/EntityLink.js';
import { ago, fullTime, plural } from '../ui/format.js';
import { Chip, EmptyState, ErrorLine, LoadError, Pill, SCROLL_FADE } from '../ui/kit.js';
import { PHONE_QUERY, useMediaQuery } from '../ui/media.js';
import { useProjectByRef } from '../ui/projects.js';
import { SHEET_FIELD, Sheet } from '../ui/Sheet.js';
import { useKitMode } from '../ui/simple.js';
import { Button, INPUT } from './controls.js';
import { sendInChunks } from './inbox/bulk-pending.js';
import { ownerCheckTask } from './inbox/reasons.js';
import { cardControls } from './inbox/answers.js';
import { CARD_LINK } from './inbox/CardAnswers.js';
import { CardFrame, ItemCard, Pills } from './inbox/ItemCard.js';
import {
  acceptPlan,
  blockHref,
  checkSessions,
  filterProjects,
  GLOBAL_PROJECT,
  groupCounts,
  inGroup,
  inProject,
  itemHref,
  NEEDS_ME_GROUP_LABELS,
  NEEDS_ME_GROUPS,
  isBatched,
  needsMeKey,
  needsMeRows,
  parseGroup,
  type NeedsMeRow,
} from './needs-me/model.js';
import { useNeedsMe } from './needs-me/query.js';
import { latestError } from '../lib/latestError.js';

export function NeedsMePage() {
  const q = useNeedsMe();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const group = parseGroup(params.get('show'));
  const [confirm, setConfirm] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const all = q.data?.items ?? [];
  const project = params.get('project');
  // The filter keeps its project after that project's last item is answered (VM-2670); its name then comes from here.
  const filtered = useProjectByRef(project ?? '', project !== null && project !== GLOBAL_PROJECT);
  const projects = filterProjects(all, project, filtered.data?.name);
  const projectName = projects.find((p) => p.slug === project)?.name ?? null;
  const ofProject = all.filter((i) => inProject(i, project));
  const shown = ofProject.filter((i) => inGroup(i, group));
  const counts = groupCounts(ofProject);
  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value === null) next.delete(key);
    else next.set(key, value);
    setParams(next, { replace: true });
  };
  const showEveryProject = () => {
    const next = new URLSearchParams(params);
    next.delete('project');
    next.delete('show');
    setParams(next, { replace: true });
  };
  const plan = acceptPlan(shown);
  const batches = new Map(needsMeRows(shown).map((row) => [row[0], row]));
  const phone = useMediaQuery(PHONE_QUERY);
  const [sheetOpen, setSheetOpen] = useState(false);
  const projectSelect =
    projects.length > 1 || project ? (
      <select
        aria-label="Project"
        className={`${INPUT} h-8 w-auto max-w-[220px] max-md:h-11 max-md:w-full max-md:max-w-none`}
        value={project ?? ''}
        onChange={(e) => setParam('project', e.target.value || null)}
      >
        <option value="">Every project</option>
        {projects.map((p) => (
          <option key={p.slug} value={p.slug}>
            {p.name}
          </option>
        ))}
      </select>
    ) : null;
  const chips = NEEDS_ME_GROUPS.map((g) =>
    g === 'all' || g === group || counts[g] ? (
      <Chip key={g} active={group === g} count={counts[g]} onClick={() => setParam('show', g === 'all' ? null : g)}>
        {NEEDS_ME_GROUP_LABELS[g]}
      </Chip>
    ) : null,
  );

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: needsMeKey });
    void qc.invalidateQueries({ queryKey: ['inbox'] });
    void qc.invalidateQueries({ queryKey: ['tasks'] });
  };
  const acceptAll = useMutation({
    // In pieces of at most INBOX_BULK_MAX ids (VM-2068).
    mutationFn: (ids: string[]) => sendInChunks({ action: 'accept_recommended', ids }),
    onSuccess: (r) => {
      setConfirm(false);
      setNotice(
        `Accepted ${plural(r.applied, 'recommended answer')}` +
          (r.skipped || r.failed ? ` · ${r.skipped} skipped · ${r.failed} failed` : ''),
      );
      refresh();
    },
  });

  return (
    <div className="mx-auto flex w-full max-w-[1240px] min-w-0 flex-col gap-3">
      <header className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="text-[12px] text-tx3 max-md:w-full" data-testid="needs-me-summary">
          {q.data
            ? q.data.count
              ? `${plural(q.data.count, 'owner action')} across projects · most blocking first`
              : 'Nothing waits for you'
            : q.error
              ? 'Could not load what needs you'
              : 'Loading…'}
        </span>
        <span className="flex-1 max-md:hidden" />
        {plan.ids.length ? (
          confirm ? (
            <span
              className="flex flex-wrap items-center gap-2 max-md:w-full"
              role="group"
              aria-label="Confirm accept all"
            >
              <span className="text-[12px] text-tx2 max-md:w-full">
                {plan.ids.length === 1
                  ? 'Answer 1 item with its recommended answer?'
                  : `Answer ${plan.ids.length} items with their recommended answers?`}{' '}
                Approvals, owner checks and chat requests stay.
              </span>
              <Button
                kind="primary"
                className="max-md:flex-1"
                disabled={acceptAll.isPending}
                onClick={() => acceptAll.mutate(plan.ids)}
              >
                Accept {plan.ids.length}
              </Button>
              <Button className="max-md:flex-1" onClick={() => setConfirm(false)}>
                Cancel
              </Button>
            </span>
          ) : (
            <Button
              kind="primary"
              className="max-md:w-full"
              title="Questions, decisions and assumptions only: approvals, owner checks and chat requests are answered one by one"
              onClick={() => {
                setNotice(null);
                setConfirm(true);
              }}
            >
              <Sparkles size={14} aria-hidden /> Accept all recommended ({plan.ids.length})
            </Button>
          )
        ) : null}
      </header>
      {acceptAll.error ? <ErrorLine className="text-[12px]">{errorMessage(acceptAll.error)}</ErrorLine> : null}
      {notice ? (
        <p role="status" className="flex items-center gap-1.5 text-[12px] text-green">
          <CircleCheck size={14} aria-hidden /> {notice}
        </p>
      ) : null}

      {all.length ? (
        phone && projectSelect ? (
          // One row on phones, the kinds in a sheet, as in the Inbox (VM-2767).
          <div className="flex min-w-0 items-center gap-2" role="group" aria-label="Show">
            <div className="min-w-0 flex-1">{projectSelect}</div>
            <button
              type="button"
              aria-haspopup="dialog"
              aria-label={group === 'all' ? 'Filter' : `Filter (${NEEDS_ME_GROUP_LABELS[group]})`}
              onClick={() => setSheetOpen(true)}
              className="relative inline-flex size-11 shrink-0 items-center justify-center rounded-md border border-bd text-tx2 hover:bg-s2"
            >
              <SlidersHorizontal size={16} aria-hidden="true" />
              {group === 'all' ? null : (
                <span className="absolute -top-1 -right-1 min-w-4 rounded-full bg-ac px-1 text-center font-mono text-[10px] leading-4 font-semibold text-ac-tx">
                  1
                </span>
              )}
            </button>
          </div>
        ) : (
          <div
            className={`flex min-w-0 items-center gap-1.5 md:flex-wrap max-md:overflow-x-auto max-md:pb-1 ${SCROLL_FADE}`}
            role="group"
            aria-label="Show"
          >
            {projectSelect}
            {chips}
          </div>
        )
      ) : null}
      {phone && sheetOpen ? (
        <Sheet
          title="Filter"
          label="Filter"
          aside={
            <button type="button" onClick={showEveryProject} className="h-11 px-2 text-[13px] text-blue">
              Reset
            </button>
          }
          onClose={() => setSheetOpen(false)}
        >
          <div className="flex flex-col gap-1 px-4 pb-3">
            <span className={SHEET_FIELD}>Kind</span>
            <div className="flex min-w-0 flex-wrap items-center gap-1.5" role="group" aria-label="Kind">
              {chips}
            </div>
          </div>
        </Sheet>
      ) : null}

      {q.error && !q.data ? (
        <LoadError what="what needs you" error={q.error} retrying={q.isFetching} onRetry={() => void q.refetch()} />
      ) : q.error ? (
        <ErrorLine className="text-[13px]">{errorMessage(q.error)}</ErrorLine>
      ) : null}
      {q.data && !all.length ? (
        <EmptyState title="Nothing needs you">
          Questions, approvals, owner checks, chat requests and health problems of every project show up here.{' '}
          <Link className="text-blue underline" to="/inbox">
            Open the Inbox
          </Link>
        </EmptyState>
      ) : null}
      {all.length && !ofProject.length ? (
        <EmptyState title={`Nothing waits in ${projectName ?? 'this project'}`}>
          <p className="mb-3 [overflow-wrap:anywhere]">
            Elsewhere {plural(all.length, 'owner action')} still {all.length === 1 ? 'waits' : 'wait'}.
          </p>
          <Button className="max-md:w-full" onClick={showEveryProject}>
            Show every project
          </Button>
        </EmptyState>
      ) : all.length && !shown.length ? (
        <EmptyState title={`Nothing waits under ${NEEDS_ME_GROUP_LABELS[group]}`}>
          <p className="mb-3 [overflow-wrap:anywhere]">
            {plural(ofProject.length, 'owner action')} of another kind still {ofProject.length === 1 ? 'waits' : 'wait'}
            {projectName ? ` in ${projectName}` : ''}.
          </p>
          <Button className="max-md:w-full" onClick={() => setParam('show', null)}>
            Show every kind
          </Button>
        </EmptyState>
      ) : null}

      <ul className="flex min-w-0 flex-col gap-2" aria-label="Owner actions">
        {checkSessions(shown).map((row) => {
          const card = (item: NeedsMeItem) => (
            <li key={`${item.source}:${item.id}`} className="min-w-0">
              <NeedsMeCard item={item} acceptAll={plan.ids.length > 0} onDone={refresh} />
            </li>
          );
          if (row.kind === 'session')
            return (
              <li key={row.key} className="min-w-0">
                <CheckSession row={row}>{row.items.map(card)}</CheckSession>
              </li>
            );
          const { item } = row;
          if (!item.inbox || !isBatched(item)) return card(item);
          // The batch's card stands at its first item; the others are inside it.
          const batch = batches.get(item);
          return batch ? (
            <li key={`${item.source}:${item.id}`} className="min-w-0">
              <InboxConfirmationBatch
                group={item.inbox.group_key!}
                items={batch.flatMap((i) => i.inbox ?? [])}
                head={
                  <span className="min-w-0 [overflow-wrap:anywhere]">{`${item.project?.name ?? 'Global'} · `}</span>
                }
                corner={<OpenLink item={item} />}
                onAnswered={refresh}
              />
            </li>
          ) : null;
        })}
      </ul>
    </div>
  );
}

/** The open owner checks of one device, site or place, to do in one go (task VM-3124); each card is answered by itself. */
function CheckSession({ row, children }: { row: Extract<NeedsMeRow, { kind: 'session' }>; children: ReactNode }) {
  const titleId = useId();
  return (
    <section
      aria-labelledby={titleId}
      data-testid="check-session"
      className="min-w-0 rounded-lg border border-bd bg-s2 p-2 max-md:rounded-xl"
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 px-1 pt-0.5 pb-2">
        <h2 id={titleId} className="min-w-0 text-[13px] font-semibold [overflow-wrap:anywhere] max-md:text-[14px]">
          {row.place}
        </h2>
        <span className="text-[12px] text-tx2">
          {plural(row.items.length, 'check')} in one session{row.minutes ? ` · ${aboutMinutes(row.minutes)}` : ''}
        </span>
      </div>
      <ul className="flex min-w-0 flex-col gap-2" aria-label={`Checks: ${row.place}`}>
        {children}
      </ul>
    </section>
  );
}

/** Opens the item where it lives: its Inbox card, or the chat it was asked in. */
function OpenLink({ item }: { item: NeedsMeItem }) {
  return (
    <Link
      to={itemHref(item)}
      className="absolute top-1 right-1.5 z-[1] inline-flex h-8 items-center rounded-md px-2 text-[12px] text-tx2 hover:bg-s3 hover:text-tx max-md:h-11 max-md:px-3"
      aria-label={`Open ${item.title}`}
    >
      Open
    </Link>
  );
}
const OPEN_ROOM = 'pr-16';

/** What an item holds up. */
function BlocksLine({ item }: { item: NeedsMeItem }) {
  const simple = useKitMode() === 'simple';
  const blocks = simple && item.kind === 'health' ? item.blocks.filter((b) => b.type !== 'node') : item.blocks;
  if (!blocks.length) return null;
  const ownTask = item.inbox && ownerCheckTask(item.inbox) ? item.inbox.tasks?.[0] : null;
  return (
    <p className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-[12px] text-tx2" data-testid="needs-me-blocks">
      <span className="text-tx3">{simple ? 'Holds up' : 'Blocks'}</span>
      {blocks.map((b, i) => {
        const to = blockHref(b, item.project);
        // An owner check's title is its task's: the line adds the key only (VM-2813).
        const label = b.type === 'task' && b.id === ownTask?.id ? ownTask.key : b.label;
        const text = b.status && b.type === 'task' ? `${label} (${b.status.replace(/_/g, ' ')})` : label;
        return (
          <span key={`${b.type}:${b.id}`} className="min-w-0 [overflow-wrap:anywhere]">
            {i > 0 ? <span className="mr-1.5 text-tx3">·</span> : null}
            {to ? (
              <Link className="hover:underline" to={to}>
                {text}
              </Link>
            ) : (
              text
            )}
          </span>
        );
      })}
    </p>
  );
}

/**
 * One owner action. An inbox item is the Inbox's own card (`ItemCard`, VM-2767) with what it blocks, its details and
 * Open; a chat request is its window, full width, in the same frame. Simple mode (VM-2202): "Blocks" reads "Holds up"
 * and a health item's "Blocks node …" is left out (the title names the node). `acceptAll`: the page offers *Accept all
 * recommended*, so an item it skips says so.
 */
export function NeedsMeCard({
  item,
  acceptAll = false,
  onDone,
}: {
  item: NeedsMeItem;
  acceptAll?: boolean;
  onDone: () => void;
}) {
  if (item.inbox) return <InboxItemCard item={item} inbox={item.inbox} acceptAll={acceptAll} onDone={onDone} />;
  if (item.request) return <RequestItemCard item={item} request={item.request} />;
  return null;
}

function frameOf(item: NeedsMeItem) {
  return {
    'aria-label': item.title,
    'data-testid': 'needs-me-item',
    'data-kind': item.kind,
    className: 'border-bd bg-s1',
  };
}

function RequestItemCard({ item, request }: { item: NeedsMeItem; request: ChatRequest }) {
  return (
    <CardFrame {...frameOf(item)} tone="ac">
      <OpenLink item={item} />
      <div className={`flex min-w-0 flex-wrap items-center gap-1.5 px-3 pt-2.5 text-[12px] text-tx3 ${OPEN_ROOM}`}>
        <Pill tone="blue">{needsMeKindLabel(item.kind).toLowerCase()}</Pill>
        {item.urgency === 'urgent' ? <Pill tone="red">urgent</Pill> : null}
        {item.blocking ? <Pill tone="ac">blocking</Pill> : null}
        <span className="flex min-w-0 flex-1 basis-32 items-center gap-1 md:justify-end">
          {item.project ? (
            <span className={ENTITY_TRUNCATE}>
              <EntityLink
                to={{ kind: 'project', slug: item.project.slug, internal: item.project.internal }}
                className={ENTITY_HIT}
                title={item.project.name}
              >
                {item.project.name}
              </EntityLink>
            </span>
          ) : (
            <span>Global</span>
          )}
          <span aria-hidden>·</span>
          <time dateTime={item.created_at} title={fullTime(item.created_at)} className="shrink-0 font-mono">
            {ago(item.created_at)}
          </time>
        </span>
      </div>
      <div className="min-w-0 px-3 pt-1.5 pb-2.5">
        <RequestFrameless value={true}>
          <ChatRequestCard request={request} />
        </RequestFrameless>
      </div>
    </CardFrame>
  );
}

/** The Inbox's card with its answer controls; items answered in the full card (secrets, re-logins) open the Inbox. */
function InboxItemCard({
  item,
  inbox,
  acceptAll,
  onDone,
}: {
  item: NeedsMeItem;
  inbox: InboxItem;
  acceptAll: boolean;
  onDone: () => void;
}) {
  const navigate = useNavigate();
  const open = () => navigate(itemHref(item));
  const [details, setDetails] = useState(false);
  const detailsId = useId();
  const answer = useMutation({
    mutationFn: (v: { option: string; text?: string | undefined }) =>
      api.ops.answerInboxItem({
        params: { id: inbox.id },
        body: { option: v.option, ...(v.text ? { text: v.text } : {}) },
      }) as Promise<InboxItem>,
    onSuccess: onDone,
  });
  const acknowledge = useMutation({
    mutationFn: () => api.ops.acknowledgeInboxItems({ body: { ids: [inbox.id] } }),
    onSuccess: onDone,
  });
  const sending = answer.isPending || acknowledge.isPending;
  const error = latestError(answer, acknowledge);
  const context = hideMarkers(inbox.context);
  const toggle = context ? (
    <button
      type="button"
      className={CARD_LINK}
      aria-expanded={details}
      aria-controls={detailsId}
      onClick={() => setDetails((d) => !d)}
    >
      {details ? 'Hide details' : inbox.type === 'owner_task' ? 'Show steps' : 'Show details'}
    </button>
  ) : null;
  // The answer row holds the toggle beside Add note; a card without one has its own row of buttons.
  const answers = cardControls(inbox).layout !== 'none';
  const button =
    inbox.type === 'health' ? (
      <Button onClick={() => acknowledge.mutate()}>Got it</Button>
    ) : inbox.has_owner_value || inbox.account_id || inbox.type === 'node' ? (
      <Button onClick={open}>Answer in the Inbox</Button>
    ) : null;
  const row = button || (!answers && toggle);
  return (
    <ItemCard
      item={inbox}
      frame={frameOf(item)}
      corner={<OpenLink item={item} />}
      cornerRoom={OPEN_ROOM}
      pills={
        <Pills
          item={inbox}
          project={item.project?.name ?? 'Global'}
          projectLink={item.project ? { slug: item.project.slug, internal: item.project.internal, exists: true } : null}
        />
      }
      actions={
        sending ? (
          <p className="px-3 pb-2.5 text-[12px] text-tx3">Sending…</p>
        ) : row ? (
          <div className="flex flex-wrap items-center gap-2 px-3 pb-2.5">
            {button}
            {answers ? null : toggle}
          </div>
        ) : null
      }
      answers={
        answers && !sending
          ? {
              focused: false,
              armed: null,
              onAnswer: (option, text) => answer.mutate({ option, text }),
              onWords: open,
              beside: toggle,
              footStart:
                acceptAll && item.recommended && !item.accept ? (
                  <span data-testid="needs-me-not-accepted" title={item.accept_skip ?? undefined}>
                    not in Accept all
                  </span>
                ) : null,
            }
          : undefined
      }
      footer={
        <>
          {details && context ? (
            <div id={detailsId} className="px-3 pb-2.5">
              <Markdown text={context} breaks={inbox.type === 'owner_task'} className="text-[13px]" />
            </div>
          ) : null}
          {error ? <ErrorLine className="px-3 pb-2.5 text-[12px]">{errorMessage(error)}</ErrorLine> : null}
        </>
      }
    >
      <BlocksLine item={item} />
    </ItemCard>
  );
}
