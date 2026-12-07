// The login card (task VM-1005): a controller or chat session asks the owner to sign in an account. Not started: the
// flow, the account, why, a node picker and Start (the owner's rights). Started: the sign-in URL with Copy/Open, the
// device code with Copy (device login) or a field for the code shown after sign-in (Claude setup-token, sent straight to
// the vault, never into the transcript), the node, the live status (waiting, failed, expired) and Start again.
// Confirmed: one line with the account and node.
import {
  LOGIN_FLOW_LABELS,
  loginCardStatus,
  loginTitle,
  type ChatRequest,
  type ChatRequestLoginSpec,
  type LoginCardStatus,
  type Node,
} from '@vibem/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound } from 'lucide-react';
import { useId, useState } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { CopyRow } from '../pages/AccountLogins.js';
import { Button, INPUT } from '../pages/controls.js';
import { useNow } from '../ui/activity.js';
import { fullTime, messageFullTime } from '../ui/format.js';
import { Pill, type Tone } from '../ui/kit.js';
import { ChatRequestDone, isChatRequestsKey, RequestShell, useRequestActions } from './chatRequestParts.js';
import { Markdown } from './markdown.js';

const STATUS: Record<LoginCardStatus, { label: string; tone: Tone }> = {
  not_started: { label: 'not started', tone: 'gray' },
  waiting: { label: 'waiting for sign-in', tone: 'blue' },
  failed: { label: 'failed', tone: 'red' },
  expired: { label: 'expired', tone: 'yellow' },
};

export function LoginRequestCard({ request }: { request: ChatRequest }) {
  const spec = request.spec as ChatRequestLoginSpec;
  const title = loginTitle(spec);
  const icon = <KeyRound size={13} className="shrink-0 text-ac" aria-hidden="true" />;
  if (request.state !== 'pending') return <ChatRequestDone request={request} title={title} />;
  return (
    <RequestShell request={request} title={title} icon={icon}>
      <PendingLogin request={request} spec={spec} />
    </RequestShell>
  );
}

function PendingLogin({ request, spec }: { request: ChatRequest; spec: ChatRequestLoginSpec }) {
  const id = useId();
  const qc = useQueryClient();
  const now = useNow(5_000);
  const status = loginCardStatus(spec, now);
  const session = spec.session;
  const [node, setNode] = useState<string>('');
  const [code, setCode] = useState('');
  const { answer, dismiss, busy, error } = useRequestActions(request);
  const needsNode = spec.flow === 'device' && !spec.node && !session;
  const nodes = useQuery({
    queryKey: ['nodes', 'list'],
    queryFn: async () => (await api.ops.listNodes({ query: { limit: 100 } })).items as Node[],
    enabled: needsNode || status === 'failed' || status === 'expired',
  });
  const start = useMutation({
    mutationFn: () => api.ops.startChatRequestLogin({ params: { id: request.id }, body: node ? { node } : {} }),
    onSuccess: () => void qc.invalidateQueries({ predicate: (q) => isChatRequestsKey(q.queryKey) }),
  });
  const working = busy || start.isPending;
  const err = start.error ?? error;
  const target = spec.create ? `new account ${spec.create.name}` : `account ${spec.account}`;
  const online = (nodes.data ?? []).filter((n) => n.status !== 'unreachable');
  const again = status === 'failed' || status === 'expired';
  return (
    <>
      <p className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-tx2">
        <Pill tone={STATUS[status].tone}>{STATUS[status].label}</Pill>
        <span className="[overflow-wrap:anywhere]">{`${LOGIN_FLOW_LABELS[spec.flow]} · ${target}`}</span>
        {session ? <span className="text-tx3">{`on ${session.node_name}`}</span> : null}
      </p>
      {spec.what ? <Markdown text={spec.what} className="mt-1 text-[13px]" /> : null}
      {session && status === 'waiting' ? (
        <div className="mt-2 flex min-w-0 flex-col gap-2 text-[12px] text-tx2" data-testid="login-session">
          {session.url ? (
            <div className="flex min-w-0 flex-col gap-1">
              <span>1. Open the sign-in page</span>
              <CopyRow value={session.url} id={`${id}-url`} link />
            </div>
          ) : null}
          {session.code ? (
            <div className="flex min-w-0 flex-col gap-1">
              <span>2. Enter this code there</span>
              <CopyRow value={session.code} id={`${id}-code`} big />
            </div>
          ) : null}
          {spec.flow === 'setup_token' ? (
            <form
              className="flex min-w-0 flex-col gap-1"
              onSubmit={(e) => {
                e.preventDefault();
                if (code.trim()) answer.mutate({ code: code.trim() }, { onSettled: () => setCode('') });
              }}
            >
              <label htmlFor={`${id}-paste`}>2. Paste the code shown after sign-in</label>
              <div className="flex min-w-0 items-center gap-1.5">
                <input
                  id={`${id}-paste`}
                  type="password"
                  className={`${INPUT} font-mono`}
                  value={code}
                  disabled={working}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setCode(e.target.value)}
                />
                <Button kind="primary" type="submit" disabled={working || !code.trim()}>
                  Finish
                </Button>
              </div>
              <span className="text-tx3">It goes to the node and the token straight into the vault.</span>
            </form>
          ) : (
            <span className="text-tx3">This card updates when the node reports the login.</span>
          )}
          <span className="text-tx3">
            {'Expires '}
            <time dateTime={session.expires_at} title={messageFullTime(session.expires_at)}>
              {fullTime(session.expires_at)}
            </time>
          </span>
        </div>
      ) : null}
      {session?.state === 'failed' && session.error ? (
        <p role="status" className="mt-1.5 min-w-0 text-[12px] text-red [overflow-wrap:anywhere]">
          {session.error}
        </p>
      ) : null}
      <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2">
        {needsNode || again ? (
          <label className="flex min-w-0 items-center gap-1.5 text-[12px] text-tx2">
            Node
            <select
              className={`${INPUT} w-auto`}
              value={node}
              disabled={working}
              onChange={(e) => setNode(e.target.value)}
            >
              <option value="">
                {needsNode ? 'Choose a node' : `as before${session ? ` (${session.node_name})` : ''}`}
              </option>
              {online.map((n) => (
                <option key={n.id} value={n.name}>
                  {n.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {status === 'waiting' ? null : (
          <Button kind="primary" disabled={working || (needsNode && !node)} onClick={() => start.mutate()}>
            {session ? 'Start again' : 'Start sign-in'}
          </Button>
        )}
        <Button disabled={working} onClick={() => dismiss.mutate()} title="Dismiss: the session is told">
          Dismiss
        </Button>
        {status === 'waiting' ? (
          <Button disabled={working} onClick={() => start.mutate()} title="Start a fresh sign-in">
            Start again
          </Button>
        ) : null}
        {err ? (
          <span role="alert" className="min-w-0 text-[12px] text-red [overflow-wrap:anywhere]">
            {errorMessage(err)}
          </span>
        ) : null}
      </div>
    </>
  );
}
