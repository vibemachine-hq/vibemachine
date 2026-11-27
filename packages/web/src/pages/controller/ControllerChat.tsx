/**
 * Chat with a controller (task 406: the project's pinned controller; task 418: the global controller): the session's
 * state, its transcript as a chat (the owner's messages from `run.input` events merged in by time, tool calls
 * collapsed — the run transcript components) and a message box. A message starts a session, goes into the running
 * one or resumes an idle one (`POST …/controller`). Refresh (task 78) ends the session after a summary; the next message
 * starts a fresh one that gets the summary.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ActivityEvent, Run } from '@vibem/shared';
import { RotateCcw, Send } from 'lucide-react';
import { useMemo, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { ApiError, api, errorMessage } from '../../lib/api.js';
import { useEventListener } from '../../lib/events.js';
import { buildBlocks, type Block } from '../../transcript/model.js';
import { TranscriptView, useRunTranscript } from '../../transcript/Transcript.js';
import { Card, Note, Pill, StatusPill } from '../../ui/kit.js';
import { Button, Dialog } from '../controls.js';
import { LIVE_STATUSES } from '../runs/model.js';

export interface ControllerChatProps {
  /** Query key of the session (`GET …/controller`). */
  queryKey: readonly unknown[];
  /** The current session; a 404 means there is none yet. */
  load: () => Promise<Run>;
  send: (text: string) => Promise<Run>;
  /** Refresh (task 78): ends the session after a summary (`POST …/controller/refresh`). */
  refresh?: () => Promise<Run>;
  /** Token scope of the session, shown in the header (`controller:<slug>`, `controller:global`). */
  scope: string;
  /** Project whose `run.*` events refresh the chat (the session's project). */
  projectId?: string | undefined;
  /** Shown while there is no session yet. */
  intro: ReactNode;
  placeholder: string;
}

/** What the session's state means for the next message. */
export function sessionHint(run: Run | null): string {
  if (!run) return 'Your first message starts the session.';
  switch (run.status) {
    case 'queued':
    case 'starting':
      return 'The session is starting — send your next message once it runs.';
    case 'running':
      return 'Running — your message goes straight into the session.';
    case 'idle':
      return 'Idle — it resumes on your next message.';
    default:
      return 'This session ended — your next message starts a new one.';
  }
}

export function ControllerChat({
  queryKey,
  load,
  send,
  refresh,
  scope,
  projectId,
  intro,
  placeholder,
}: ControllerChatProps) {
  const qc = useQueryClient();
  const session = useQuery({
    queryKey,
    queryFn: async () => {
      try {
        return await load();
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    },
    // A starting session turns `running` on the node's report; poll until then (events refresh it too).
    refetchInterval: (q) => (q.state.data && ['queued', 'starting'].includes(q.state.data.status) ? 2000 : 30_000),
  });
  const run = session.data ?? null;
  useEventListener((e) => {
    if (!e.type.startsWith('run.') || e.type === 'run.event') return;
    if (projectId && e.project_id !== projectId) return;
    void qc.invalidateQueries({ queryKey });
    if (run) void qc.invalidateQueries({ queryKey: inputsKey(run.id) });
  });
  const [text, setText] = useState('');
  const say = useMutation({
    mutationFn: (t: string) => send(t),
    onSuccess: (r) => {
      setText('');
      qc.setQueryData(queryKey, r);
      void qc.invalidateQueries({ queryKey: inputsKey(r.id) });
    },
  });
  const [confirmRefresh, setConfirmRefresh] = useState(false);
  const [refreshed, setRefreshed] = useState(false);
  const doRefresh = useMutation({
    mutationFn: () => refresh!(),
    onSuccess: () => {
      setConfirmRefresh(false);
      setRefreshed(true);
      qc.setQueryData(queryKey, null);
      void qc.invalidateQueries({ queryKey });
    },
  });
  const starting = run?.status === 'queued' || run?.status === 'starting';
  const canRefresh = Boolean(refresh) && (run?.status === 'running' || run?.status === 'idle');
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    const t = text.trim();
    if (t && !say.isPending && !starting) say.mutate(t);
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit();
  };

  return (
    <Card className="flex min-w-0 flex-col">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-bd px-4 py-2.5 text-[12px]">
        <span className="font-mono text-tx2">{scope}</span>
        {run ? (
          <>
            <StatusPill status={run.status} />
            <span className="font-mono text-tx3">{`${run.provider} ${run.model}`}</span>
          </>
        ) : null}
        <span className="ml-auto text-tx3" aria-live="polite">
          {refreshed && !run
            ? 'Refreshed — your next message starts a fresh session with a summary.'
            : sessionHint(run)}
        </span>
        {canRefresh ? (
          <Button
            onClick={() => setConfirmRefresh(true)}
            title="End this session and start the next one from a summary"
            label="Refresh session"
          >
            <RotateCcw size={13} aria-hidden="true" />
            <span>Refresh</span>
          </Button>
        ) : null}
      </div>
      {confirmRefresh ? (
        <Dialog
          title="Refresh the controller?"
          onClose={() => setConfirmRefresh(false)}
          actions={
            <>
              <Button onClick={() => setConfirmRefresh(false)}>Keep session</Button>
              <Button kind="primary" disabled={doRefresh.isPending} onClick={() => doRefresh.mutate()}>
                Refresh
              </Button>
            </>
          }
        >
          This session ends. VibeMachine writes a summary — your last messages, open items and recent decisions — and
          your next message starts a fresh session that reads it. Use it when the conversation got long or off track.
          {doRefresh.error ? <p className="mt-2 text-red">{errorMessage(doRefresh.error)}</p> : null}
        </Dialog>
      ) : null}
      {session.error ? (
        <Note tone="red">{errorMessage(session.error)}</Note>
      ) : session.isPending ? (
        <Note>Loading…</Note>
      ) : run ? (
        <ChatTranscript run={run} />
      ) : (
        <div className="px-4 py-6 text-[13px] text-tx2">{intro}</div>
      )}
      <form className="flex items-end gap-2 border-t border-bd px-4 py-3" onSubmit={submit}>
        <textarea
          aria-label="Message"
          className="min-h-[44px] flex-1 resize-y rounded-md border border-bd bg-s2 px-3 py-2 text-[13px] text-tx placeholder:text-tx3"
          rows={2}
          maxLength={20_000}
          value={text}
          placeholder={placeholder}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKey}
        />
        <Button type="submit" kind="primary" disabled={!text.trim() || say.isPending || starting} label="Send">
          <Send size={14} aria-hidden="true" />
          <span className="max-md:sr-only">Send</span>
        </Button>
      </form>
      {say.error ? <p className="px-4 pb-3 text-[12px] text-red">{errorMessage(say.error)}</p> : null}
    </Card>
  );
}

const inputsKey = (runId: string) => ['runs', runId, 'inputs'] as const;

/** The owner's messages of a session (`run.input` activity, oldest first) as transcript blocks. */
export function ownerBlocks(events: readonly Pick<ActivityEvent, 'id' | 'ts' | 'actor' | 'data'>[]): Block[] {
  return [...events]
    .sort((a, b) => a.ts.localeCompare(b.ts))
    .map((e) => ({
      type: 'owner' as const,
      key: `input-${e.id}`,
      seq: 0,
      at: e.ts,
      action: 'message',
      text: typeof e.data.text === 'string' ? e.data.text : '',
      by: e.actor,
    }));
}

/** Transcript blocks with the owner's messages placed before the first block that came after them. */
export function mergeByTime(blocks: readonly Block[], owner: readonly Block[]): Block[] {
  if (owner.length === 0) return [...blocks];
  const out: Block[] = [];
  let i = 0;
  for (const b of blocks) {
    while (i < owner.length && owner[i]!.at <= b.at) out.push(owner[i++]!);
    out.push(b);
  }
  while (i < owner.length) out.push(owner[i++]!);
  return out;
}

function ChatTranscript({ run }: { run: Run }) {
  const live = LIVE_STATUSES.has(run.status);
  const snap = useRunTranscript(run.id, live);
  const inputs = useQuery({
    queryKey: inputsKey(run.id),
    queryFn: async () =>
      (await api.ops.listActivity({ query: { run: run.id, type: 'run.input', limit: 200 } as never }))
        .items as ActivityEvent[],
  });
  const blocks = useMemo(
    () => mergeByTime(buildBlocks(snap.items, snap.facts), ownerBlocks(inputs.data ?? [])),
    [snap, inputs.data],
  );
  return (
    <div className="px-2 py-2">
      {blocks.length === 0 && !snap.loading ? (
        <p className="px-2 py-4 text-[13px] text-tx3">
          {live ? 'Waiting for the first reply…' : 'Nothing in this session yet.'}
        </p>
      ) : (
        <TranscriptView
          blocks={blocks}
          live={live}
          loading={snap.loading}
          error={snap.error ? errorMessage(snap.error) : null}
        />
      )}
      {run.status === 'idle' ? (
        <p className="px-2 pt-1 text-[12px] text-tx3">
          <Pill tone="tx3">idle</Pill> The session sleeps; your next message resumes it with its history.
        </p>
      ) : null}
    </div>
  );
}
