/**
 * SecretField (inline secrets, task VM-66, VM-43): every field that takes a secret accepts the value directly. "Paste
 * value" (default) is a password-style input — the master stores it in the vault under a generated name and keeps
 * only the reference; "Use existing secret" is a searchable vault picker. When the field already references a secret,
 * it shows "Stored in vault as X · used by Y"; pasting a new value then rotates that secret (or creates a new one when
 * X was created by hand). The value it reports is the API's `SecretInput`: `{value}`, `{secret}` or null (unchanged).
 * The chat's secret window (VM-995) adds a multi-line value (SSH keys keep their line breaks), a file upload and a
 * third mode, "Generate key pair", whose content the caller renders (the value is then null).
 * Integration credentials (VM-1194) add "Secrets integration": an external ref `<integration>:<mount>/<path>#<key>`
 * into a `secrets` integration (HashiCorp Vault, VM-852), picked from the list and typed as `mount/path#key`.
 */
import { useQuery } from '@tanstack/react-query';
import { parseExternalSecretRef, type Secret, type SecretInput } from '@vibem/shared';
import { Eye, EyeOff, KeyRound, Search, Upload } from 'lucide-react';
import { useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { api } from '../lib/api.js';
import { Segmented } from '../pages/controls.js';
import { SECRETS_KEY } from '../pages/settings/VaultSettings.js';
import { LoadError } from './kit.js';

const FIELD =
  'h-9 w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 text-[13px] text-tx placeholder:text-tx3 hover:border-tx3 max-md:h-11';

export type SecretFieldMode = 'paste' | 'existing' | 'generate' | 'external';
type Mode = SecretFieldMode;

/** Largest file the upload reads (the vault's value limit, SECRET_VALUE_MAX). */
const UPLOAD_MAX = 65_536;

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

/**
 * The external ref an "external" field stands for (VM-1194): `<source>:<mount/path#key>`, or a problem to show once
 * something was typed (null ref = nothing usable yet).
 */
export function externalRefOf(source: string, path: string): { ref: string | null; problem: string | null } {
  const p = path.trim();
  if (!source) return { ref: null, problem: 'Pick a secrets integration.' };
  if (!p) return { ref: null, problem: null };
  const ref = `${source}:${p}`;
  return parseExternalSecretRef(ref)
    ? { ref, problem: null }
    : { ref: null, problem: 'Expected mount/path#key, e.g. kv/vibem/github#token.' };
}

/** "Stored in vault as X · used by Y" for a field that references `name`; an external ref says where it is read. */
export function StoredIn({ name, secrets }: { name: string; secrets: readonly Secret[] | undefined }) {
  const ext = parseExternalSecretRef(name);
  if (ext) {
    return (
      <span className="flex min-w-0 items-start gap-1.5 text-[12px] text-tx2" data-testid="secret-stored-in">
        <KeyRound size={13} className="mt-0.5 shrink-0 text-tx3" aria-hidden="true" />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          Read from <span className="font-mono text-tx">{ext.integration}</span> at{' '}
          <span className="font-mono text-tx">{`${ext.mount}/${ext.path}#${ext.key}`}</span>
        </span>
      </span>
    );
  }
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
  multiline = false,
  upload = false,
  generate,
  external,
  onProblem,
  onModeChange,
  initialMode,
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
  /** A textarea instead of a one-line input (keys and certificates keep their line breaks). */
  multiline?: boolean;
  /** An "Upload file" button that reads a text file into the value. */
  upload?: boolean;
  /** A third mode "Generate key pair" showing this content (the caller generates; the value is null). */
  generate?: { label: string; content: ReactNode };
  /**
   * A mode "Secrets integration" with these `secrets` integrations to pick from (VM-1194): the value is then
   * `{secret: "<integration>:<mount>/<path>#<key>"}`. Offered when the list is not empty or `current` is such a ref.
   */
  external?: readonly string[];
  /** The external ref typed is unusable (true) or fine/not in that mode (false): the form blocks saving meanwhile. */
  onProblem?: (problem: boolean) => void;
  onModeChange?: (mode: SecretFieldMode) => void;
  /** The mode it opens in (default "Paste value"; an external ref opens "Secrets integration"). */
  initialMode?: SecretFieldMode;
}) {
  const id = useId();
  const secrets = useSecrets(!pasteOnly);
  const currentExt = current ? parseExternalSecretRef(current) : null;
  const sources = [...(external ?? [])];
  if (currentExt && !sources.includes(currentExt.integration)) sources.unshift(currentExt.integration);
  const offerExternal = external !== undefined && sources.length > 0;
  const [mode, setMode] = useState<Mode>(
    currentExt && offerExternal
      ? 'external'
      : initialMode === 'generate' && !generate
        ? 'paste'
        : initialMode === 'existing' && pasteOnly
          ? 'paste'
          : (initialMode ?? 'paste'),
  );
  const [source, setSource] = useState(currentExt?.integration ?? sources[0] ?? '');
  const [path, setPath] = useState(currentExt ? `${currentExt.mount}/${currentExt.path}#${currentExt.key}` : '');
  const [pathTouched, setPathTouched] = useState(false);
  const [shown, setShown] = useState(false);
  const [filter, setFilter] = useState('');
  const [uploadError, setUploadError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const pasted = value && typeof value === 'object' && 'value' in value ? value.value : '';
  const picked =
    value === null ? (current ?? '') : typeof value === 'string' ? value : 'secret' in value ? value.secret : '';
  const list = secrets.data ?? [];
  const needle = filter.trim().toLowerCase();
  const matches = list.filter(
    (s) => !needle || s.name.toLowerCase().includes(needle) || usedByText(s).toLowerCase().includes(needle),
  );
  const ext = externalRefOf(source, path);
  const setExternal = (src: string, p: string) => {
    const next = externalRefOf(src, p);
    // The stored ref typed again is "unchanged"; a usable new one is the value; anything else blocks saving.
    onChange(next.ref && next.ref !== current ? { secret: next.ref } : null);
    onProblem?.(next.ref === null && (p.trim() !== '' || !current));
  };
  const switchMode = (m: Mode) => {
    setMode(m);
    setUploadError('');
    onChange(null); // switching back and forth never leaks a half-typed value into the other mode
    if (m === 'external') setExternal(source, path);
    else onProblem?.(false);
    onModeChange?.(m);
  };
  const modes: readonly Mode[] = [
    'paste',
    ...(generate ? (['generate'] as const) : []),
    'existing',
    ...(offerExternal ? (['external'] as const) : []),
  ];
  const readFile = (file: File | undefined) => {
    if (!file) return;
    if (file.size > UPLOAD_MAX) {
      setUploadError(`${file.name} is larger than 64 KiB.`);
      return;
    }
    setUploadError('');
    void file.text().then(
      (text) => onChange(text.trim() ? { value: text } : null),
      () => setUploadError(`${file.name} could not be read.`),
    );
  };
  const valueProps = {
    id: `${id}-value`,
    'aria-label': `${label} value`,
    autoComplete: 'off',
    spellCheck: false,
    value: pasted,
    disabled,
    placeholder: current ? 'Paste a new value to replace it' : placeholder,
  };
  return (
    <div className="flex min-w-0 flex-col gap-1.5 text-[12px] text-tx2" role="group" aria-labelledby={`${id}-label`}>
      <span className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <span id={`${id}-label`}>{label}</span>
        {pasteOnly ? null : (
          <Segmented
            label={`${label}: source`}
            value={mode}
            options={modes}
            fill={modes.length > 2}
            labels={{
              paste: upload ? 'Paste or upload' : 'Paste value',
              existing: 'Use existing secret',
              generate: generate?.label ?? 'Generate',
              external: 'Secrets integration',
            }}
            onChange={switchMode}
            disabled={disabled}
          />
        )}
      </span>
      {current ? <StoredIn name={current} secrets={secrets.data} /> : null}
      {mode === 'external' && offerExternal ? (
        <div className="flex min-w-0 flex-col gap-1" data-testid="secret-external">
          <span className="flex min-w-0 gap-2 max-md:flex-col">
            <select
              aria-label={`${label}: secrets integration`}
              className={`${FIELD} md:w-44 md:shrink-0`}
              value={source}
              disabled={disabled}
              onChange={(e) => {
                setSource(e.target.value);
                setExternal(e.target.value, path);
              }}
            >
              {sources.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
            <input
              aria-label={`${label}: path and key`}
              className={`${FIELD} font-mono`}
              value={path}
              placeholder="kv/app/github#token"
              autoComplete="off"
              spellCheck={false}
              disabled={disabled}
              aria-invalid={pathTouched && ext.problem ? true : undefined}
              onChange={(e) => {
                setPath(e.target.value);
                setExternal(source, e.target.value);
              }}
              onBlur={() => setPathTouched(true)}
            />
          </span>
          {pathTouched && ext.problem ? (
            <span className="text-red">{ext.problem}</span>
          ) : (
            <span className="text-tx3">
              Read from the integration (KV v2: mount/path#key) when used; only the reference is kept here.
            </span>
          )}
        </div>
      ) : mode === 'generate' && generate ? (
        <div className="min-w-0" data-testid="secret-generate">
          {generate.content}
        </div>
      ) : mode === 'paste' ? (
        <>
          <span className="relative flex min-w-0">
            {multiline ? (
              <textarea
                {...valueProps}
                rows={4}
                className={`${FIELD} h-auto min-h-[88px] resize-y py-2 pr-10 font-mono text-[12px] max-md:h-auto`}
                // Masked like a password until shown (keys are long: no dots in a password input, no line breaks).
                style={shown ? undefined : ({ WebkitTextSecurity: 'disc' } as CSSProperties)}
                onChange={(e) => onChange(e.target.value ? { value: e.target.value } : null)}
              />
            ) : (
              <input
                {...valueProps}
                type={shown ? 'text' : 'password'}
                className={`${FIELD} pr-10 font-mono`}
                onChange={(e) => onChange(e.target.value ? { value: e.target.value } : null)}
              />
            )}
            <button
              type="button"
              className={`absolute top-0 right-0 flex w-9 items-center justify-center text-tx3 hover:text-tx ${multiline ? 'h-9' : 'h-full'}`}
              aria-label={shown ? 'Hide value' : 'Show value'}
              onClick={() => setShown((s) => !s)}
            >
              {shown ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
            </button>
          </span>
          {upload ? (
            <span className="flex min-w-0 flex-wrap items-center gap-2">
              <input
                ref={fileRef}
                type="file"
                className="hidden"
                aria-label={`${label}: file`}
                disabled={disabled}
                onChange={(e) => {
                  readFile(e.target.files?.[0]);
                  e.target.value = ''; // the same file again reads again
                }}
              />
              <button
                type="button"
                disabled={disabled}
                onClick={() => fileRef.current?.click()}
                className="inline-flex h-7 items-center gap-1.5 rounded-md border border-bd bg-s2 px-2 text-[12px] text-tx hover:border-tx3 disabled:opacity-60 max-md:h-9"
              >
                <Upload size={13} aria-hidden="true" />
                Upload file
              </button>
              {uploadError ? (
                <span role="alert" className="text-red">
                  {uploadError}
                </span>
              ) : pasted && !shown ? (
                <span className="text-tx3">{`${pasted.length} characters`}</span>
              ) : null}
            </span>
          ) : null}
          <span className="text-tx3">
            {current
              ? pasted
                ? list.find((s) => s.name === current)?.created_for
                  ? `Saving replaces the value of ${current} (rotation).`
                  : currentExt
                    ? `The new value is stored in the vault instead of reading it from ${currentExt.integration}.`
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
              data-discard-ok
              aria-label={`Search vault secrets for ${label}`}
              className={`${FIELD} pl-8`}
              value={filter}
              placeholder="Search secrets…"
              disabled={disabled}
              onChange={(e) => setFilter(e.target.value)}
            />
          </span>
          {secrets.error && list.length === 0 ? (
            // Not "the vault is empty": what it holds is not known (VM-2554).
            <div className="min-w-0 rounded-md border border-bd bg-s1 [overflow-wrap:anywhere]">
              <LoadError
                what="the vault secrets"
                error={secrets.error}
                retrying={secrets.isFetching}
                onRetry={() => void secrets.refetch()}
              />
            </div>
          ) : (
            <ul
              role="listbox"
              aria-label={`Vault secrets for ${label}`}
              className="max-h-44 min-w-0 overflow-y-auto rounded-md border border-bd bg-s1"
            >
              {secrets.data === undefined ? (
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
          )}
        </div>
      )}
      {hint ? <span className="text-tx3">{hint}</span> : null}
    </div>
  );
}
