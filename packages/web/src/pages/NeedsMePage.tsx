/**
 * 'Needs me' (task VM-1752): every open owner action of every project in one queue — inbox questions, decisions,
 * approvals, assumptions, owner checks, health items and the chat requests that wait (plans, diffs, owner actions,
 * sign-ins) — most blocking first, each with what it blocks, the recommended answer and its answer controls in place.
 * *Accept all recommended* answers the safe kinds at once (never approvals, owner checks or chat requests). The Inbox
 * and the chats stay; each card opens its item there.
 */
import { needsMeKindLabel, type InboxItem, type NeedsMeItem } from '@vibem/shared';
import { hideMarkers } from '@vibem/shared/light';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowUpRight, CircleCheck, Sparkles } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { api, errorMessage } from '../lib/api.js';
import { ChatRequestCard } from '../transcript/ChatRequestCard.js';
import { Markdown } from '../transcript/markdown.js';
import { ENTITY_HIT, EntityLink } from '../ui/EntityLink.js';
import { ago, plural } from '../ui/format.js';
import { Chip, EmptyState, ErrorLine, LoadError, Pill, type Tone } from '../ui/kit.js';
import { useProjectByRef } from '../ui/projects.js';
import { ExpertOnly, useKitMode } from '../ui/simple.js';
import { Button, INPUT } from './controls.js';
import { sendInChunks } from './inbox/bulk-pending.js';
import { CardAnswers } from './inbox/CardAnswers.js';
import {
  acceptPlan,
  blockHref,
  filterProjects,
  GLOBAL_PROJECT,
  groupCounts,
  inGroup,
  inProject,
  itemHref,
  NEEDS_ME_GROUP_LABELS,
  NEEDS_ME_GROUPS,
  needsMeKey,
  parseGroup,
} from './needs-me/model.js';
import { useNeedsMe } from './needs-me/query.js';
import { latestError } from '../lib/latestError.js';

function kindTone(item: NeedsMeItem): Tone {
  if (item.kind === 'approval' || item.kind === 'owner_task') return 'ac';
  if (item.kind === 'health' || item.kind === 'limit' || item.kind === 'node') return 'red';
  if (item.source === 'chat_request') return 'blue';
  return 'gray';
}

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
        <div className="flex min-w-0 flex-wrap items-center gap-1.5" role="group" aria-label="Show">
          {projects.length > 1 || project ? (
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
          ) : null}
          {NEEDS_ME_GROUPS.map((g) =>
            g === 'all' || g === group || counts[g] ? (
              <Chip
                key={g}
                active={group === g}
                count={counts[g]}
                onClick={() => setParam('show', g === 'all' ? null : g)}
              >
                {NEEDS_ME_GROUP_LABELS[g]}
              </Chip>
            ) : null,
          )}
        </div>
      ) : null}

      {q.error && !q.data ? (
        <LoadError what="what needs you" error={q.error} retrying={q.isFetching} onRetry={() => void q.refetch()} />
      ) : q.error ? (
        <ErrorLine className="text-[13px]">{errorMessage(q.error)}</ErrorLine>
      ) : null}
      {q.data && !all.length ? (
        <EmptyState title="Nothing needs you">
          Questions, approvals, owner checks, chat requests and health problems of every project show up here.{' '}
          <Link className="text-ac underline" to="/inbox">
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
        {shown.map((item) => (
          <li key={`${item.source}:${item.id}`}>
            <NeedsMeCard item={item} onDone={refresh} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * One owner action. Simple mode (VM-2202) drops what repeats inside the card: the "Recommended X" line (the ★ on the
 * option button says it), a health item's "Blocks node …" (the title names the node) and "Open in Inbox" (the head
 * has Open ↗); "Blocks" reads "Holds up".
 */
export function NeedsMeCard({ item, onDone }: { item: NeedsMeItem; onDone: () => void }) {
  const navigate = useNavigate();
  const simple = useKitMode() === 'simple';
  const href = itemHref(item);
  const blocks = simple && item.kind === 'health' ? item.blocks.filter((b) => b.type !== 'node') : item.blocks;
  return (
    <article
      className="flex min-w-0 flex-col rounded-lg border border-bd bg-s1"
      aria-label={item.title}
      data-testid="needs-me-item"
      data-kind={item.kind}
    >
      <div className="flex min-w-0 flex-col gap-1 px-3 pt-2.5 pb-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[12px] text-tx3">
          <Pill tone={kindTone(item)}>{needsMeKindLabel(item.kind)}</Pill>
          {item.blocking ? <Pill tone="ac">blocking</Pill> : null}
          {item.urgency === 'urgent' ? <Pill tone="red">urgent</Pill> : null}
          {item.project ? (
            <EntityLink
              to={{ kind: 'project', slug: item.project.slug, internal: item.project.internal }}
              className={`min-w-0 break-words [overflow-wrap:anywhere] ${ENTITY_HIT}`}
            >
              {item.project.name}
            </EntityLink>
          ) : (
            <span>Global</span>
          )}
          <span aria-hidden>·</span>
          <span className="shrink-0">{ago(item.created_at)}</span>
          <span className="flex-1" />
          <Link
            to={href}
            className="inline-flex shrink-0 items-center gap-0.5 text-tx2 hover:text-tx max-md:min-h-11"
            aria-label={`Open ${item.title}`}
          >
            Open <ArrowUpRight size={13} aria-hidden />
          </Link>
        </div>
        {/* A chat request's window below carries its title. */}
        {item.request ? null : (
          <h3 className="text-[14px] font-semibold break-words [overflow-wrap:anywhere]">{item.title}</h3>
        )}
        {blocks.length ? (
          <p
            className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-[12px] text-tx2"
            data-testid="needs-me-blocks"
          >
            <span className="text-tx3">{simple ? 'Holds up' : 'Blocks'}</span>
            {blocks.map((b, i) => {
              const to = blockHref(b, item.project);
              const text = b.status && b.type === 'task' ? `${b.label} (${b.status.replace(/_/g, ' ')})` : b.label;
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
        ) : null}
        {item.recommended && !simple ? (
          <p className="text-[12px] text-tx2" data-testid="needs-me-recommended">
            <span className="text-tx3">Recommended</span> {item.recommended.label}
            {!item.accept && item.accept_skip && item.source === 'inbox' ? (
              <span className="text-tx3"> · answered one by one</span>
            ) : null}
          </p>
        ) : null}
      </div>
      {item.inbox ? (
        <InboxAnswer item={item.inbox} onDone={onDone} onOpen={() => navigate(href)} />
      ) : item.request ? (
        <div className="min-w-0 px-3 pb-2.5">
          <ChatRequestCard request={item.request} />
        </div>
      ) : null}
    </article>
  );
}

/** The inbox card's own answer controls; health and items answered in the card (secrets, re-logins) open the Inbox. */
function InboxAnswer({ item, onDone, onOpen }: { item: InboxItem; onDone: () => void; onOpen: () => void }) {
  const [details, setDetails] = useState(false);
  const answer = useMutation({
    mutationFn: (v: { option: string; text?: string | undefined }) =>
      api.ops.answerInboxItem({
        params: { id: item.id },
        body: { option: v.option, ...(v.text ? { text: v.text } : {}) },
      }) as Promise<InboxItem>,
    onSuccess: onDone,
  });
  const acknowledge = useMutation({
    mutationFn: () => api.ops.acknowledgeInboxItems({ body: { ids: [item.id] } }),
    onSuccess: onDone,
  });
  const context = hideMarkers(item.context);
  return (
    <>
      {context ? (
        <div className="px-3 pb-2">
          <button
            type="button"
            className="text-[12px] text-tx3 hover:text-tx max-md:min-h-11"
            aria-expanded={details}
            onClick={() => setDetails((d) => !d)}
          >
            {details ? 'Hide details' : item.type === 'owner_task' ? 'Show steps' : 'Show details'}
          </button>
          {details ? <Markdown text={context} className="mt-1 text-[13px]" /> : null}
        </div>
      ) : null}
      {answer.isPending || acknowledge.isPending ? (
        <p className="px-3 pb-2.5 text-[12px] text-tx3">Sending…</p>
      ) : (
        <CardAnswers
          item={item}
          focused={false}
          armed={null}
          onAnswer={(option, text) => answer.mutate({ option, text })}
          onWords={onOpen}
        />
      )}
      {item.type === 'health' ? (
        <div className="flex flex-wrap gap-2 px-3 pb-2.5">
          <Button disabled={acknowledge.isPending} onClick={() => acknowledge.mutate()}>
            Got it
          </Button>
          <ExpertOnly>
            <Button onClick={onOpen}>Open in Inbox</Button>
          </ExpertOnly>
        </div>
      ) : item.has_owner_value || item.account_id || item.type === 'node' ? (
        <div className="flex flex-wrap gap-2 px-3 pb-2.5">
          <Button onClick={onOpen}>Answer in the Inbox</Button>
        </div>
      ) : null}
      {latestError(answer, acknowledge) ? (
        <ErrorLine className="px-3 pb-2.5 text-[12px]">{errorMessage(latestError(answer, acknowledge))}</ErrorLine>
      ) : null}
    </>
  );
}
