/**
 * Claude "Log in here (recommended)" (task 545): a node runs `claude setup-token`
 * (`POST /accounts/setup-token`), the owner signs in on Claude's page in a new tab and pastes the code it shows
 * (`POST /accounts/setup-token/:login_id`); the token goes straight into the vault of a new account (`create`, the
 * Add-account wizard) or of an existing one (`account`, re-login). Closing before the finish cancels the pending
 * login (`DELETE`, best-effort).
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Account, SetupTokenFinish, SetupTokenPrompt } from '@vibem/shared';
import { Check, Copy, ExternalLink, Loader2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, ApiError, errorMessage } from '../lib/api.js';
import { copyText } from '../ui/clipboard.js';
import { fullTime } from '../ui/format.js';
import { countdown } from './AccountLogins.js';
import { NoReadyNode, useHasReadyNode } from './NoReadyNode.js';
import { Button } from './controls.js';

/** Where the token goes: a new Claude subscription account or an existing Claude account (id or name). */
export type SetupTarget = { create: NonNullable<SetupTokenFinish['create']> } | { account: string };

export const LOGIN_HELP = (
  <>
    A node runs <code className="font-mono text-tx">claude setup-token</code>; you sign in with your Claude subscription
    in a new tab and paste the code it shows. The token goes straight into the vault.
  </>
);

/** The body of `POST /accounts/setup-token/:login_id`. */
export function finishBody(code: string, target: SetupTarget): SetupTokenFinish {
  return { code: code.trim(), ...target };
}

export type LoginProblem = { message: string; fallback?: boolean; restart: boolean };

/** What to tell the owner about a failed start or finish (and whether "Start again" / the paste fallback helps). */
export function loginProblem(err: unknown, phase: 'start' | 'finish'): LoginProblem {
  const reason = err instanceof ApiError ? (err.details as { reason?: string } | undefined)?.reason : undefined;
  const status = err instanceof ApiError ? err.status : -1;
  if (phase === 'start' && status === 409 && reason === 'node_unavailable') {
    return {
      message:
        'No connected node can run the login (it needs an up-to-date node). Use "Paste a setup token" instead: run ' +
        'claude setup-token on any machine with Claude Code.',
      fallback: true,
      restart: true,
    };
  }
  if (phase === 'finish' && status === 400 && reason === 'bad_code') {
    return {
      message: 'Claude refused the code. Check that you pasted all of it, or start again for a new sign-in page.',
      restart: true,
    };
  }
  if (phase === 'finish' && status === 404) {
    return { message: 'This login expired. Start again for a new sign-in page.', restart: true };
  }
  // 409 name taken (finish): fix the name and press Finish again — the login is still pending.
  if (phase === 'finish' && status === 409) return { message: errorMessage(err), restart: false };
  return { message: errorMessage(err), restart: true };
}

/**
 * The whole step: Start → spinner → the sign-in link, node, expiry and the code input → Finish. `target` null keeps
 * Finish disabled (e.g. the wizard's name is empty). `onFallback` offers a switch to "Paste a setup token".
 */
export function SetupTokenLogin({
  target,
  onDone,
  onFallback,
  actionSlot,
}: {
  target: SetupTarget | null;
  onDone: (a: Account) => void;
  onFallback?: () => void;
  /** The dialog footer to put Start in (VM-433: the primary action sits in the footer, like every other method). */
  actionSlot?: HTMLElement | null;
}) {
  const qc = useQueryClient();
  const hasNode = useHasReadyNode();
  const [code, setCode] = useState('');
  const [now, setNow] = useState(() => Date.now());
  // The login still waiting on the node: cancelled when the step goes away (dialog closed, Back) or restarts.
  const pending = useRef<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (pending.current) cancelLogin(pending.current);
      pending.current = null;
    };
  }, []);
  const start = useMutation({
    mutationFn: () => api.ops.startSetupToken({ body: {} }) as Promise<SetupTokenPrompt>,
    onSuccess: (p) => {
      // Closed while the node was starting: nobody will finish this login.
      if (!alive.current) return cancelLogin(p.login_id);
      pending.current = p.login_id;
      setNow(Date.now());
    },
  });
  const finish = useMutation({
    mutationFn: (p: SetupTokenPrompt) =>
      api.ops.finishSetupToken({
        params: { login_id: p.login_id },
        body: finishBody(code, target!),
      }) as Promise<Account>,
    onSuccess: (a) => {
      pending.current = null;
      setCode('');
      void qc.invalidateQueries({ queryKey: ['accounts'] });
      onDone(a);
    },
  });
  const prompt = start.data;
  const expired = prompt ? Date.parse(prompt.expires_at) <= now : false;
  useEffect(() => {
    if (!prompt || expired) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [prompt, expired]);

  const restart = () => {
    if (pending.current) cancelLogin(pending.current);
    pending.current = null;
    setCode('');
    finish.reset();
    start.reset();
    start.mutate();
  };
  const problem = start.error
    ? loginProblem(start.error, 'start')
    : finish.error
      ? loginProblem(finish.error, 'finish')
      : expired
        ? { message: 'The sign-in page expired. Start again for a new one.', restart: true }
        : null;

  return (
    <div className="flex min-w-0 flex-col gap-3 text-[13px] text-tx2">
      {/* No ready node (VM-401): the login cannot start; say so and point to the paths that need none. */}
      {hasNode === false && !prompt ? (
        <div className="flex flex-col gap-2">
          <NoReadyNode>
            No node is ready: a node runs the login. Without one, paste a setup token (run claude setup-token on any
            machine with Claude Code) or add an API key account.
          </NoReadyNode>
          {onFallback ? (
            <div>
              <Button onClick={onFallback}>Paste a setup token</Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {!prompt && !start.isPending && !start.error
        ? actionSlot
          ? createPortal(
              <Button kind="primary" disabled={hasNode === false} onClick={() => start.mutate()}>
                Start
              </Button>,
              actionSlot,
            )
          : actionSlot === undefined && (
              <div>
                <Button kind="primary" disabled={hasNode === false} onClick={() => start.mutate()}>
                  Start
                </Button>
              </div>
            )
        : null}
      {start.isPending ? (
        <p role="status" className="flex items-center gap-1.5">
          <Loader2 size={14} className="animate-spin" aria-hidden="true" />
          Starting the login on a node… (up to a minute)
        </p>
      ) : null}
      {prompt ? (
        <SetupTokenPromptView
          prompt={prompt}
          now={now}
          code={code}
          onCode={setCode}
          canFinish={!!target && !expired && code.trim().length > 0 && !finish.isPending}
          finishing={finish.isPending}
          onFinish={() => finish.mutate(prompt)}
        />
      ) : null}
      {problem ? (
        <div role="alert" className="flex flex-col gap-2">
          <p className="text-[12px] break-words text-red">{problem.message}</p>
          <div className="flex flex-wrap gap-2">
            {problem.restart ? <Button onClick={restart}>Start again</Button> : null}
            {problem.fallback && onFallback ? <Button onClick={onFallback}>Paste a setup token</Button> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function cancelLogin(loginId: string) {
  void api.ops.cancelSetupToken({ params: { login_id: loginId } }).catch(() => undefined);
}

/** The prompt: "Open sign-in page" + Copy URL (the URL is never printed), node, expiry, the code input and Finish. */
export function SetupTokenPromptView({
  prompt,
  now,
  code,
  onCode,
  canFinish,
  finishing,
  onFinish,
}: {
  prompt: SetupTokenPrompt;
  now: number;
  code: string;
  onCode: (v: string) => void;
  canFinish: boolean;
  finishing: boolean;
  onFinish: () => void;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <p>
          <span className="font-semibold text-tx">1. </span>
          Sign in with your Claude subscription:
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <a
            href={prompt.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-9 items-center gap-1.5 rounded-md bg-ac px-3.5 text-[13px] font-semibold text-ac-tx hover:opacity-90 max-md:h-11"
          >
            <ExternalLink size={14} aria-hidden="true" />
            Open sign-in page
          </a>
          <Button onClick={() => void copyText(prompt.url).then((ok) => setCopied(ok))}>
            {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
            {copied ? 'Copied' : 'Copy URL'}
          </Button>
        </div>
        <p className="text-[12px] break-words text-tx3">
          {`Running on ${prompt.node_name} · `}
          <span className="font-mono" title={fullTime(prompt.expires_at)}>
            {`expires in ${countdown(prompt.expires_at, now)}`}
          </span>
        </p>
      </div>
      <label className="flex flex-col gap-1.5">
        <span>
          <span className="font-semibold text-tx">2. </span>
          Paste the code
        </span>
        <span className="flex min-w-0 items-center gap-2">
          <input
            className="h-9 min-w-0 flex-1 rounded-md border border-bd bg-bg px-2.5 font-mono text-[13px] text-tx max-md:h-11"
            autoComplete="off"
            spellCheck={false}
            value={code}
            placeholder="Code from the sign-in page"
            onChange={(e) => onCode(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              if (canFinish) onFinish();
            }}
          />
          <Button kind="primary" disabled={!canFinish} onClick={onFinish}>
            {finishing ? 'Finishing…' : 'Finish'}
          </Button>
        </span>
      </label>
    </div>
  );
}
