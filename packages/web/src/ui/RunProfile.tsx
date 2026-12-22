/**
 * Run profile pickers and badge (VM-1913, part of VM-1782): who runs a task's or a lane's dev runs — an account (one
 * account, or any account of a provider), a model of that account's provider and one of the provider's efforts, each
 * optional, plus whether a limited or unusable chosen account may fall back to another. Used by the task dialog, the
 * task drawer, the lane dialogs and the board cards / lane headers (badge).
 */
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  PROVIDER_NAMES,
  PROVIDERS,
  RUN_PROFILE_PROVIDER_PREFIX,
  runProfileProvider,
  type Account,
  type Effort,
  type RunProfile,
} from '@vibem/shared';
import { Cpu } from 'lucide-react';
import { useId, useState } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { Button, Dialog } from '../pages/controls.js';
import { useModelCatalog } from './modelCatalog.js';
import { ModelPicker } from './ModelPicker.js';
import {
  EMPTY_PROFILE,
  profileBody,
  profileEfforts,
  profileFormOf,
  profileProvider,
  profileText,
  profileTitle,
  withAccount,
  type ProfileAccount,
  type RunProfileForm,
} from './runProfileModel.js';

/** The accounts for the pickers (the Usage page's list); empty while loading or without the right to read them. */
export function useProfileAccounts(): ProfileAccount[] {
  const q = useQuery({
    queryKey: ['accounts', 'list'],
    queryFn: async () => (await api.ops.listAccounts({ query: { limit: 100 } })).items as Account[],
    staleTime: 60_000,
    retry: false,
  });
  return q.data ?? [];
}

/** A compact badge for a set profile (board cards, lane headers, the drawer). */
export function RunProfileBadge({
  profile,
  from,
  wide = false,
}: {
  profile: RunProfile;
  from?: string;
  /** Up to the container's width (the drawer) instead of a card's 200 px. */
  wide?: boolean;
}) {
  const title = from ? `${profileTitle(profile)} (from ${from})` : profileTitle(profile);
  return (
    <span
      data-testid="run-profile-badge"
      title={title}
      aria-label={title}
      className={`inline-flex ${wide ? 'max-w-full' : 'max-w-[200px]'} min-w-0 items-center gap-1 rounded border border-bd px-1.5 font-mono text-[11px] leading-[18px] text-tx2`}
    >
      <Cpu size={11} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0 truncate">{profileText(profile)}</span>
    </span>
  );
}

const field =
  'h-9 w-full min-w-0 rounded-md border border-bd bg-bg px-2.5 text-[13px] text-tx placeholder:text-tx3 max-md:h-11';

/**
 * The Account, Model and Effort pickers and the fallback switch. The model list holds the account's provider's models
 * only; the effort list the provider's efforts. "Clear" empties every field.
 */
export function RunProfileFields({
  value,
  onChange,
  accounts,
  scope = 'task',
}: {
  value: RunProfileForm;
  onChange: (f: RunProfileForm) => void;
  accounts: readonly ProfileAccount[];
  /** Words of the hints: a task's runs or a lane's tasks. */
  scope?: 'task' | 'lane';
}) {
  const id = useId();
  const catalog = useModelCatalog();
  const provider = profileProvider(value.account, accounts);
  const efforts = profileEfforts(provider);
  const known = !value.account || runProfileProvider(value.account) || accounts.some((a) => a.name === value.account);
  const set = profileBody(value) !== null;
  return (
    <fieldset className="flex min-w-0 flex-col gap-2" data-testid="run-profile-fields">
      <legend className="sr-only">Run profile</legend>
      <div className="grid grid-cols-3 gap-3 max-md:grid-cols-1">
        <div className="flex min-w-0 flex-col gap-1">
          <label className="text-[12px] text-tx2" htmlFor={`${id}-acc`}>
            Account
          </label>
          <select
            id={`${id}-acc`}
            value={value.account}
            onChange={(e) => onChange(withAccount(value, e.target.value, accounts, catalog))}
            className={field}
          >
            <option value="">Default</option>
            {PROVIDERS.map((p) => (
              <optgroup key={p} label={PROVIDER_NAMES[p]}>
                <option value={`${RUN_PROFILE_PROVIDER_PREFIX}${p}`}>{`Any ${PROVIDER_NAMES[p]} account`}</option>
                {accounts
                  .filter((a) => a.provider === p)
                  .map((a) => (
                    <option key={a.name} value={a.name}>
                      {a.name}
                    </option>
                  ))}
              </optgroup>
            ))}
            {known ? null : <option value={value.account}>{`${value.account} (unknown)`}</option>}
          </select>
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-[12px] text-tx2">Model</span>
          <ModelPicker
            label="Model"
            value={value.model}
            provider={provider}
            placeholder="the mode's model"
            inputClassName={field}
            onChange={(m) => onChange({ ...value, model: m })}
          />
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <label className="text-[12px] text-tx2" htmlFor={`${id}-eff`}>
            Effort
          </label>
          <select
            id={`${id}-eff`}
            value={value.effort}
            onChange={(e) => onChange({ ...value, effort: e.target.value as Effort | '' })}
            className={field}
          >
            <option value="">Default</option>
            {efforts.map((e) => (
              <option key={e} value={e}>
                {e}
              </option>
            ))}
            {value.effort && !efforts.includes(value.effort) ? (
              <option value={value.effort}>{`${value.effort} (not for this provider)`}</option>
            ) : null}
          </select>
        </div>
      </div>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <label className="flex min-h-9 items-center gap-2 text-[13px] max-md:min-h-11">
          <input
            type="checkbox"
            checked={value.allow_fallback}
            onChange={(e) => onChange({ ...value, allow_fallback: e.target.checked })}
            className="size-4 accent-[var(--ac)]"
          />
          Fall back to another account when this one is limited
        </label>
        <button
          type="button"
          disabled={!set}
          onClick={() => onChange(EMPTY_PROFILE)}
          className="inline-flex h-7 items-center rounded-md px-2 text-[12px] text-blue hover:bg-s2 disabled:text-tx3 disabled:hover:bg-transparent max-md:h-11"
        >
          Clear
        </button>
      </div>
      <p className="text-[11px] text-tx3">
        {scope === 'lane'
          ? "The lane's tasks run with it unless a task sets its own. Empty fields: the usual choice."
          : "Dev runs of the task use it instead of the lane's. Empty fields: the usual choice."}
      </p>
    </fieldset>
  );
}

/** A dialog that edits one profile and saves it (null clears it) with `save`. */
export function RunProfileDialog({
  title,
  initial,
  scope = 'task',
  save,
  onClose,
}: {
  title: string;
  initial: RunProfile | null | undefined;
  scope?: 'task' | 'lane';
  save: (p: RunProfile | null) => Promise<unknown>;
  onClose: () => void;
}) {
  const accounts = useProfileAccounts();
  const [form, setForm] = useState<RunProfileForm>(() => profileFormOf(initial));
  const m = useMutation({ mutationFn: () => save(profileBody(form)), onSuccess: onClose });
  return (
    <Dialog
      title={title}
      wide
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={m.isPending} onClick={() => m.mutate()}>
            {m.isPending ? 'Saving…' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <RunProfileFields value={form} onChange={setForm} accounts={accounts} scope={scope} />
        {m.error ? (
          <p role="alert" className="text-[13px] break-words text-red">
            {errorMessage(m.error)}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
