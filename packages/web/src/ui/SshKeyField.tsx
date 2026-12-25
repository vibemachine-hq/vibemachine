/**
 * SSH key of a repo with an ssh remote (VM-2176): shown as soon as the remote is an ssh URL in Add repo, the repo's
 * settings and New project. Three ways to give a key: generate an ed25519 pair (the master keeps the private key in
 * the vault and shows the public key, with a Copy button and the provider's deploy-key page), paste or upload a
 * private key (stored in the vault for the repo), or pick an existing vault secret. Without one the field warns: runs
 * then use the project deploy key, and fail to clone until the remote knows it.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { deployKeyPage, type SecretInput, type SshKeyGenerated } from '@vibem/shared';
import { Check, Copy, ExternalLink, TriangleAlert } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { Button } from '../pages/controls.js';
import { SECRETS_KEY } from '../pages/settings/VaultSettings.js';
import { useCopied } from './clipboard.js';
import { SecretField, type SecretFieldMode } from './SecretField.js';

const KEY_PLACEHOLDER = 'Paste a private key (-----BEGIN OPENSSH PRIVATE KEY----- …), without a passphrase'; // secret-scan: allow (placeholder)

/** A public key to copy, with where it goes on the remote's provider (deploy keys, write access for pushes). */
export function SshPublicKey({ value, remote, intro }: { value: string; remote: string; intro?: ReactNode }) {
  const id = useId();
  const [copied, copy] = useCopied();
  const page = deployKeyPage(remote);
  return (
    <span className="flex min-w-0 flex-col gap-1 text-[12px]" data-testid="ssh-public-key">
      {intro ? <span className="text-tx2">{intro}</span> : null}
      <span className="flex min-w-0 items-start gap-1.5">
        <textarea
          id={`${id}-key`}
          readOnly
          rows={3}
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
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-bd bg-s2 text-tx2 hover:text-tx max-md:h-11 max-md:w-11"
        >
          {copied ? (
            <Check size={14} className="text-green" aria-hidden="true" />
          ) : (
            <Copy size={14} aria-hidden="true" />
          )}
        </button>
      </span>
      <span className="text-tx3">
        Add it as a deploy key on the remote, with write access (runs push their branch).
        {page ? (
          <>
            {' '}
            <a
              href={page.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-blue hover:underline"
            >
              {`${page.provider} deploy keys`}
              <ExternalLink size={11} aria-hidden="true" />
            </a>
          </>
        ) : null}
      </span>
    </span>
  );
}

/** The form uses the vault secret `name` as its key: the repo's key, or the value picked now. */
export function usesKey(name: string, current: string | null | undefined, value: SecretInput | null): boolean {
  if (value === null) return current === name;
  return typeof value === 'string' ? value === name : 'secret' in value && value.secret === name;
}

export function SshKeyField({
  remote,
  keyName,
  current,
  value,
  onChange,
  withoutKey,
}: {
  /** The ssh remote the key is for (the deploy-key link). */
  remote: string;
  /** Vault name suggested for a generated key (`<PROJECT>_<REPO>_SSH`; the master picks `_2`… when taken). */
  keyName: string;
  /** The key the repo has now (repo settings). */
  current?: string | null;
  value: SecretInput | null;
  onChange: (v: SecretInput | null) => void;
  /** What happens without a key, for the warning (the project deploy key and where it is shown). */
  withoutKey: string;
}) {
  const qc = useQueryClient();
  const [mode, setMode] = useState<SecretFieldMode>(current ? 'existing' : 'generate');
  const [generated, setGenerated] = useState<SshKeyGenerated | null>(null);
  const generate = useMutation({
    mutationFn: () => api.ops.generateSshKey({ body: { name: keyName } }) as Promise<SshKeyGenerated>,
    onSuccess: (g) => {
      setGenerated(g);
      onChange({ secret: g.name });
      void qc.invalidateQueries({ queryKey: SECRETS_KEY });
    },
  });
  // "Remove key" (the form's own button) drops a generated key: back to the start, else the owner would add a public key
  // on the remote that the repo does not use (VM-2556). Other modes keep it for the way back to "Generate".
  if (mode === 'generate' && generated && !usesKey(generated.name, current, value)) setGenerated(null);
  const none = !current && value === null;
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="ssh-key-field">
      <SecretField
        label="SSH key"
        current={current ?? null}
        value={value}
        initialMode={mode}
        multiline
        upload
        placeholder={KEY_PLACEHOLDER}
        hint="The master and nodes use it for this remote only; runs never see it."
        onChange={onChange}
        onModeChange={(m) => {
          setMode(m);
          // Back to "Generate" after a key was generated: that key is the value again.
          if (m === 'generate' && generated) onChange({ secret: generated.name });
        }}
        generate={{
          label: 'Generate key pair',
          content: generated ? (
            <SshPublicKey
              value={generated.public_key}
              remote={remote}
              intro={
                <>
                  Generated <span className="font-mono [overflow-wrap:anywhere]">{generated.fingerprint}</span>. Copy
                  the public key now (Test access shows it again later):
                </>
              }
            />
          ) : (
            <span className="flex min-w-0 flex-col gap-1.5 text-[12px] text-tx2">
              <span>
                VibeMachine generates an ed25519 key pair: the private key goes to the vault as{' '}
                <span className="font-mono text-tx [overflow-wrap:anywhere]">{keyName}</span>, you get the public key to
                add on the remote.
              </span>
              <span>
                <Button disabled={generate.isPending} onClick={() => generate.mutate()}>
                  {generate.isPending ? 'Generating…' : 'Generate'}
                </Button>
              </span>
              {generate.error ? <span className="text-red">{errorMessage(generate.error)}</span> : null}
            </span>
          ),
        }}
      />
      {none ? (
        <p className="flex min-w-0 items-start gap-1.5 text-[12px] text-yellow" data-testid="ssh-key-missing">
          <TriangleAlert size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0">{`No SSH key: ${withoutKey}`}</span>
        </p>
      ) : null}
    </div>
  );
}
