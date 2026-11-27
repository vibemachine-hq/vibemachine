/**
 * Accounts › "+ Account" (task 393, artboard Accounts): `POST /accounts {provider, name, kind, secret?}`. The
 * credential is a vault secret (Claude setup-token, API keys) or a node login (Codex device login, started from
 * Logins per node afterwards). The API's rules are mirrored so the dialog never sends a request it would refuse: an
 * API key needs a secret, a Codex subscription cannot have one.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ACCOUNT_KINDS, PROVIDERS, type Account, type AccountKind, type Provider } from '@vibem/shared';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { Button, Dialog } from './controls.js';

export type Credential = 'secret' | 'node';

/** Which credential kinds an account may use (API.md /accounts). */
export function credentialOptions(provider: Provider, kind: AccountKind): Credential[] {
  if (kind === 'api_key') return ['secret'];
  if (provider === 'codex') return ['node'];
  return ['secret', 'node'];
}

const CREDENTIAL_LABEL: Record<Credential, string> = {
  secret: 'Vault secret (one credential, every node)',
  node: 'Node login (device code, once per node)',
};

const field = 'h-9 w-full rounded-md border border-bd bg-bg px-2.5 text-[13px] text-tx max-md:h-11';

export function AddAccountDialog({ onClose, onCreated }: { onClose: () => void; onCreated?: (a: Account) => void }) {
  const qc = useQueryClient();
  const [provider, setProvider] = useState<Provider>('claude');
  const [kind, setKind] = useState<AccountKind>('subscription');
  const [name, setName] = useState('');
  const options = credentialOptions(provider, kind);
  const [credential, setCredential] = useState<Credential>('secret');
  const cred = options.includes(credential) ? credential : options[0]!;
  const [secret, setSecret] = useState('');
  const secrets = useQuery({
    queryKey: ['secrets', 'account-picker'],
    queryFn: async () => (await api.ops.listSecrets({ query: { limit: 200 } as never })).items as { name: string }[],
    enabled: cred === 'secret',
  });
  const names = (secrets.data ?? []).map((s) => s.name).filter((n) => !n.startsWith('VIBEM_DEPLOY_KEY_'));
  const create = useMutation({
    mutationFn: () =>
      api.ops.createAccount({
        body: { provider, name: name.trim(), kind, ...(cred === 'secret' ? { secret } : {}) },
      }) as Promise<Account>,
    onSuccess: (a) => {
      void qc.invalidateQueries({ queryKey: ['accounts'] });
      onCreated?.(a);
      onClose();
    },
  });
  const valid = name.trim().length > 0 && (cred === 'node' || secret !== '');
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (valid && !create.isPending) create.mutate();
  };
  return (
    <Dialog
      title="Add a provider account"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!valid || create.isPending} onClick={() => submit()}>
            {create.isPending ? 'Adding…' : 'Add account'}
          </Button>
        </>
      }
    >
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <div className="grid grid-cols-2 gap-3">
          <label className="flex min-w-0 flex-col gap-1">
            <span className="text-[12px] text-tx3">Provider</span>
            <select className={field} value={provider} onChange={(e) => setProvider(e.target.value as Provider)}>
              {PROVIDERS.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>
          <label className="flex min-w-0 flex-col gap-1">
            <span className="text-[12px] text-tx3">Kind</span>
            <select className={field} value={kind} onChange={(e) => setKind(e.target.value as AccountKind)}>
              {ACCOUNT_KINDS.map((k) => (
                <option key={k} value={k}>
                  {k === 'api_key' ? 'API key' : 'subscription'}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">Name</span>
          <input
            className={`${field} font-mono`}
            value={name}
            placeholder={`${provider}-main`}
            autoFocus
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <fieldset className="flex flex-col gap-1.5">
          <legend className="mb-1 text-[12px] text-tx3">Credential</legend>
          {options.map((o) => (
            <label key={o} className="flex items-center gap-2 text-[13px] max-md:min-h-11">
              <input type="radio" name="credential" checked={cred === o} onChange={() => setCredential(o)} />
              {CREDENTIAL_LABEL[o]}
            </label>
          ))}
        </fieldset>
        {cred === 'secret' ? (
          <label className="flex flex-col gap-1">
            <span className="text-[12px] text-tx3">Vault secret</span>
            <select
              className={`${field} font-mono`}
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              aria-label="Vault secret"
            >
              <option value="">{names.length ? 'Choose a secret…' : 'No secrets yet (Settings › Secrets)'}</option>
              {names.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
            <span className="text-[12px] text-tx3">
              {provider === 'claude' && kind === 'subscription' ? (
                <>
                  The token printed by <span className="font-mono">claude setup-token</span>.
                </>
              ) : (
                'The provider API key.'
              )}
            </span>
          </label>
        ) : (
          <p className="text-[12px] text-tx3">
            After adding it, log in on each node from Accounts › Logins per node (a device code you confirm in the
            browser).
          </p>
        )}
        {create.error ? <p className="text-[12px] text-red">{errorMessage(create.error)}</p> : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
