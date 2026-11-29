/**
 * SecretField (inline secrets, task VM-66, VM-43): every field that takes a secret accepts the value directly. "Paste
 * value" (default) is a password-style input — the master stores it in the vault under a generated name and keeps
 * only the reference; "Use existing secret" is a searchable vault picker. When the field already references a secret,
 * it shows "Stored in vault as X · used by Y"; pasting a new value then rotates that secret (or creates a new one when
 * X was created by hand). The value it reports is the API's `SecretInput`: `{value}`, `{secret}` or null (unchanged).
 */
import { useQuery } from '@tanstack/react-query';
import type { Secret, SecretInput } from '@vibem/shared';
import { Eye, EyeOff, KeyRound, Search } from 'lucide-react';
import { useId, useState } from 'react';
import { api } from '../lib/api.js';
import { Segmented } from '../pages/controls.js';
import { SECRETS_KEY } from '../pages/settings/VaultSettings.js';

const FIELD =
  'h-9 w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 text-[13px] text-tx placeholder:text-tx3 hover:border-tx3 max-md:h-11';

type Mode = 'paste' | 'existing';

/** The vault list shared with Settings › Secrets (metadata only, with `used_by`). */
export function useSecrets(enabled = true) {
  return useQuery({
    queryKey: SECRETS_KEY,
    queryFn: async () => (await api.ops.listSecrets({ query: { limit: 200 } })).items as Secret[],
    enabled,
  });
}

/** "used by git provider a, account b" from a secret's `used_by` (empty when unknown or unused). */
export function usedByText(secret: Pick<Secret, 'used_by'> | undefined): string {
  return (secret?.used_by ?? []).map((u) => u.label).join(', ');
}

/** "Stored in vault as X · used by Y" for a field that references `name`. */
export function StoredIn({ name, secrets }: { name: string; secrets: readonly Secret[] | undefined }) {
  const meta = secrets?.find((s) => s.name === name);
  const users = usedByText(meta);
  return (
    <span className="flex min-w-0 items-start gap-1.5 text-[12px] text-tx2" data-testid="secret-stored-in">
      <KeyRound size={13} className="mt-0.5 shrink-0 text-tx3" aria-hidden="true" />
      <span className="min-w-0 [overflow-wrap:anywhere]">
        Stored in vault as <span className="font-mono text-tx">{name}</span>
        {users ? ` · used by ${users}` : ''}
        {meta === undefined && secrets ? <span className="text-red"> · missing from the vault</span> : null}
      </span>
    </span>
  );
}

export function SecretField({
  label,
  current,
  value,
  onChange,
  placeholder = 'Paste value',
  hint,
  disabled,
  pasteOnly = false,
}: {
  /** Visible label, e.g. "Admin token". */
  label: string;
  /** The secret the field references now (edit forms); null/undefined = new. */
  current?: string | null | undefined;
  value: SecretInput | null;
  onChange: (v: SecretInput | null) => void;
  placeholder?: string;
  /** Extra line under the field (what the secret is for). */
  hint?: string;
  disabled?: boolean;
  /** Only "Paste value", without reading the vault (the setup wizard: nobody is signed in yet, task VM-44). */
  pasteOnly?: boolean;
}) {
  const id = useId();
  const secrets = useSecrets(!pasteOnly);
  const [mode, setMode] = useState<Mode>('paste');
  const [shown, setShown] = useState(false);
  const [filter, setFilter] = useState('');
  const pasted = value && typeof value === 'object' && 'value' in value ? value.value : '';
  const picked =
    value === null ? (current ?? '') : typeof value === 'string' ? value : 'secret' in value ? value.secret : '';
  const list = secrets.data ?? [];
  const needle = filter.trim().toLowerCase();
  const matches = list.filter(
    (s) => !needle || s.name.toLowerCase().includes(needle) || usedByText(s).toLowerCase().includes(needle),
  );
  const switchMode = (m: Mode) => {
    setMode(m);
    onChange(null); // switching back and forth never leaks a half-typed value into the other mode
  };
  return (
    <div className="flex min-w-0 flex-col gap-1.5 text-[12px] text-tx2" role="group" aria-labelledby={`${id}-label`}>
      <span className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <span id={`${id}-label`}>{label}</span>
        {pasteOnly ? null : (
          <Segmented
            label={`${label}: source`}
            value={mode}
            options={['paste', 'existing'] as const}
            labels={{ paste: 'Paste value', existing: 'Use existing secret' }}
            onChange={switchMode}
            disabled={disabled}
          />
        )}
      </span>
      {current ? <StoredIn name={current} secrets={secrets.data} /> : null}
      {mode === 'paste' ? (
        <>
          <span className="relative flex min-w-0">
            <input
              id={`${id}-value`}
              aria-label={`${label} value`}
              type={shown ? 'text' : 'password'}
              autoComplete="off"
              spellCheck={false}
              className={`${FIELD} pr-10 font-mono`}
              value={pasted}
              disabled={disabled}
              placeholder={current ? 'Paste a new value to replace it' : placeholder}
              onChange={(e) => onChange(e.target.value ? { value: e.target.value } : null)}
            />
            <button
              type="button"
              className="absolute top-0 right-0 flex h-full w-9 items-center justify-center text-tx3 hover:text-tx"
              aria-label={shown ? 'Hide value' : 'Show value'}
              onClick={() => setShown((s) => !s)}
            >
              {shown ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
            </button>
          </span>
          <span className="text-tx3">
            {current
              ? pasted
                ? list.find((s) => s.name === current)?.created_for
                  ? `Saving replaces the value of ${current} (rotation).`
                  : `${current} was created by hand: the new value is stored as a new vault secret.`
                : 'Leave empty to keep the stored value.'
              : 'Stored encrypted in the vault for you; only its name is kept here.'}
          </span>
        </>
      ) : (
        <div className="flex min-w-0 flex-col gap-1">
          <span className="relative flex min-w-0">
            <Search
              size={14}
              className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-tx3"
              aria-hidden="true"
            />
            <input
              aria-label={`Search vault secrets for ${label}`}
              className={`${FIELD} pl-8`}
              value={filter}
              placeholder="Search secrets…"
              disabled={disabled}
              onChange={(e) => setFilter(e.target.value)}
            />
          </span>
          <ul
            role="listbox"
            aria-label={`Vault secrets for ${label}`}
            className="max-h-44 min-w-0 overflow-y-auto rounded-md border border-bd bg-s1"
          >
            {secrets.isLoading ? (
              <li className="px-2.5 py-2 text-tx3">Loading…</li>
            ) : matches.length === 0 ? (
              <li className="px-2.5 py-2 text-tx3">
                {list.length ? 'No secret matches.' : 'The vault is empty: paste the value instead.'}
              </li>
            ) : (
              matches.map((s) => {
                const selected = s.name === picked;
                const users = usedByText(s);
                return (
                  <li
                    key={s.name}
                    role="option"
                    aria-selected={selected}
                    tabIndex={0}
                    onClick={() => !disabled && onChange({ secret: s.name })}
                    onKeyDown={(e) => {
                      if ((e.key === 'Enter' || e.key === ' ') && !disabled) {
                        e.preventDefault();
                        onChange({ secret: s.name });
                      }
                    }}
                    className={`flex min-w-0 cursor-pointer flex-col px-2.5 py-1.5 max-md:py-2.5 ${
                      selected ? 'bg-s3 text-tx' : 'hover:bg-s2'
                    }`}
                  >
                    <span className="truncate font-mono text-[12px]">{s.name}</span>
                    {users ? <span className="truncate text-[11px] text-tx3">{`used by ${users}`}</span> : null}
                  </li>
                );
              })
            )}
          </ul>
        </div>
      )}
      {hint ? <span className="text-tx3">{hint}</span> : null}
    </div>
  );
}
