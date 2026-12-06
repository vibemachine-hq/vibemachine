// The secret window (task VM-995): a controller or chat session asked for a secret. The owner pastes or uploads the
// value, lets the master generate an SSH key pair, or picks an existing vault secret (the SecretField of VM-66). The
// value goes to the vault only; the session gets the name, scope and type — and a generated key's public key, which
// the window then shows to copy to the server.
import {
  CHAT_SECRET_TYPE_LABELS,
  SECRET_NAME_PATTERN,
  chatSecretTitle,
  type ChatRequest,
  type ChatRequestSecretAnswer,
  type ChatRequestSecretSpec,
  type ChatSecretScope,
  type SecretInput,
} from '@vibem/shared';
import { Check, Copy, KeyRound, ShieldCheck } from 'lucide-react';
import { useId, useState } from 'react';
import { errorMessage } from '../lib/api.js';
import { Button, INPUT, Segmented } from '../pages/controls.js';
import { useCopied } from '../ui/clipboard.js';
import { SecretField, type SecretFieldMode } from '../ui/SecretField.js';
import { ChatRequestDone, RequestShell, useRequestActions } from './chatRequestParts.js';
import { Markdown } from './markdown.js';

const PLACEHOLDERS: Record<ChatRequestSecretSpec['type'], string> = {
  ssh_private_key: '-----BEGIN OPENSSH PRIVATE KEY-----',
  token: 'Paste the token',
  user_password: 'user:password',
  text: 'Paste the value',
};

export function SecretRequestCard({ request }: { request: ChatRequest }) {
  const spec = request.spec as ChatRequestSecretSpec;
  const title = chatSecretTitle(spec);
  if (request.state !== 'pending') {
    const publicKey = (request.answer as ChatRequestSecretAnswer | null)?.public_key;
    return (
      <ChatRequestDone request={request} title={title}>
        {publicKey ? <PublicKey value={publicKey} hint={spec.public_key_hint} /> : null}
      </ChatRequestDone>
    );
  }
  return <PendingSecret request={request} spec={spec} title={title} />;
}

/**
 * The answer a secret window submits, or null while it is incomplete: an existing secret's name, a key pair to
 * generate, or the pasted/uploaded value under `secret.value` (the one field the master's body redaction exempts).
 */
export function secretAnswerBody(
  mode: SecretFieldMode,
  name: string,
  scope: ChatSecretScope,
  input: SecretInput | null,
): Record<string, unknown> | null {
  if (mode === 'existing') {
    const picked = input && typeof input === 'object' && 'secret' in input ? input.secret : null;
    return picked ? { source: 'existing', name: picked } : null;
  }
  if (!SECRET_NAME_PATTERN.test(name)) return null;
  if (mode === 'generate') return { source: 'generate', name, scope };
  const pasted = input && typeof input === 'object' && 'value' in input ? input.value : null;
  return pasted?.trim() ? { source: 'value', name, scope, secret: { value: pasted } } : null;
}

function PendingSecret({ request, spec, title }: { request: ChatRequest; spec: ChatRequestSecretSpec; title: string }) {
  const id = useId();
  const { answer, dismiss, busy, error } = useRequestActions(request);
  const [name, setName] = useState(spec.name);
  const [scope, setScope] = useState<ChatSecretScope>(spec.scope);
  const [mode, setMode] = useState<SecretFieldMode>('paste');
  const [input, setInput] = useState<SecretInput | null>(null);
  const ssh = spec.type === 'ssh_private_key';
  const nameOk = SECRET_NAME_PATTERN.test(name);
  const body = secretAnswerBody(mode, name, scope, input);
  const submit = () => {
    if (body && !busy) answer.mutate(body);
  };
  const action = mode === 'existing' ? 'Use this secret' : mode === 'generate' ? 'Generate key pair' : 'Store secret';
  return (
    <RequestShell
      request={request}
      title={title}
      icon={<KeyRound size={13} className="shrink-0 text-ac" aria-hidden="true" />}
    >
      <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-tx2">
        <span className="rounded border border-bd bg-s2 px-1.5 py-px">{CHAT_SECRET_TYPE_LABELS[spec.type]}</span>
        <span className="flex items-center gap-1 text-tx3">
          <ShieldCheck size={13} aria-hidden="true" />
          Only the name reaches the session; the value stays in the vault.
        </span>
      </p>
      {spec.description ? <Markdown text={spec.description} className="mt-1 text-[13px]" /> : null}
      <form
        className="mt-2 flex min-w-0 flex-col gap-2.5"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {mode === 'existing' ? null : (
          <div className="flex min-w-0 flex-wrap items-end gap-x-3 gap-y-2">
            <label className="flex min-w-0 flex-[1_1_16rem] flex-col gap-1 text-[12px] text-tx2" htmlFor={`${id}-name`}>
              Name
              <input
                id={`${id}-name`}
                className={`${INPUT} font-mono`}
                value={name}
                disabled={busy}
                maxLength={128}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={!nameOk}
                aria-describedby={nameOk ? undefined : `${id}-name-error`}
                onChange={(e) => setName(e.target.value.trim())}
              />
            </label>
            <div className="flex min-w-0 flex-col gap-1 text-[12px] text-tx2">
              <span>Scope</span>
              <Segmented
                label="Scope"
                value={scope}
                options={spec.project ? (['project', 'global'] as const) : (['global'] as const)}
                labels={{ project: `Project ${spec.project ?? ''}`, global: 'Global' }}
                onChange={setScope}
                disabled={busy}
              />
            </div>
            {nameOk ? null : (
              <span id={`${id}-name-error`} role="alert" className="basis-full text-[12px] text-red">
                Letters, digits and _, not starting with a digit (it is also the environment variable name).
              </span>
            )}
          </div>
        )}
        <SecretField
          label={CHAT_SECRET_TYPE_LABELS[spec.type]}
          value={input}
          onChange={setInput}
          placeholder={PLACEHOLDERS[spec.type]}
          disabled={busy}
          multiline={ssh || spec.type === 'text'}
          upload
          onModeChange={setMode}
          {...(ssh
            ? {
                generate: {
                  label: 'Generate key pair',
                  content: (
                    <p className="text-[12px] text-tx2">
                      VibeMachine generates an ed25519 key pair: the private key goes to the vault, and you get the
                      public key to copy to the server
                      {spec.public_key_hint ? (
                        <>
                          {' '}
                          (<span className="text-tx">{spec.public_key_hint}</span>)
                        </>
                      ) : null}
                      .
                    </p>
                  ),
                },
              }
            : {})}
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button kind="primary" type="submit" disabled={busy || !body}>
            {action}
          </Button>
          <Button
            disabled={busy}
            onClick={() => dismiss.mutate()}
            title="Dismiss: the session is told you did not answer"
          >
            Dismiss
          </Button>
          {error ? (
            <span role="alert" className="min-w-0 text-[12px] text-red [overflow-wrap:anywhere]">
              {errorMessage(error)}
            </span>
          ) : null}
        </div>
      </form>
    </RequestShell>
  );
}

/** A generated key pair's public key, to copy to the server. */
function PublicKey({ value, hint }: { value: string; hint?: string | undefined }) {
  const id = useId();
  const [copied, copy] = useCopied();
  return (
    <span className="mt-1.5 flex min-w-0 flex-col gap-1" data-testid="secret-public-key">
      <span className="text-tx2">
        {hint ? `Public key — add it to ${hint}:` : 'Public key — add it to the server:'}
      </span>
      <span className="flex min-w-0 items-start gap-1.5">
        <textarea
          id={`${id}-key`}
          readOnly
          rows={2}
          aria-label="Public key"
          value={value}
          className="min-w-0 flex-1 resize-none rounded-md border border-bd bg-s1 px-2 py-1.5 font-mono text-[11px] break-all text-tx"
          onFocus={(e) => e.currentTarget.select()}
        />
        <button
          type="button"
          onClick={() => copy(value, `${id}-key`)}
          aria-label={copied ? 'Copied' : 'Copy public key'}
          title="Copy public key"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-bd bg-s2 text-tx2 hover:text-tx max-md:h-10 max-md:w-10"
        >
          {copied ? (
            <Check size={14} className="text-green" aria-hidden="true" />
          ) : (
            <Copy size={14} aria-hidden="true" />
          )}
        </button>
      </span>
    </span>
  );
}
