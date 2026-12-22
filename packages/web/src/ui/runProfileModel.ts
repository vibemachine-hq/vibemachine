/**
 * Run profile form helpers (VM-1913, part of VM-1782): the pickers' state, the profile it sends, the provider an account
 * choice means, the efforts it offers and the badge's text. The components are in `RunProfile.tsx`.
 */
import {
  EFFORTS,
  MODEL_CATALOG,
  PROVIDER_EFFORTS,
  PROVIDER_NAMES,
  PROVIDERS,
  findModel,
  normalizeRunProfile,
  runProfileProvider,
  type Account,
  type CatalogModel,
  type Effort,
  type Provider,
  type RunProfile,
} from '@vibem/shared';

/** The pickers' state: plain strings as the inputs hold them; '' = not set. */
export interface RunProfileForm {
  /** An account name, `provider:<p>` or ''. */
  account: string;
  model: string;
  effort: Effort | '';
  allow_fallback: boolean;
}

export const EMPTY_PROFILE: RunProfileForm = { account: '', model: '', effort: '', allow_fallback: false };

/** The accounts a picker offers: what the account fields need. */
export type ProfileAccount = Pick<Account, 'name' | 'provider'>;

/** The form state of a stored profile (null = nothing set). */
export function profileFormOf(p: RunProfile | null | undefined): RunProfileForm {
  return {
    account: p?.account ?? '',
    model: p?.model ?? '',
    effort: p?.effort ?? '',
    allow_fallback: p?.allow_fallback ?? false,
  };
}

/** The profile to send: unset fields dropped; null when nothing is set (clears it). */
export function profileBody(f: RunProfileForm): RunProfile | null {
  return normalizeRunProfile({
    ...(f.account.trim() ? { account: f.account.trim() } : {}),
    ...(f.model.trim() ? { model: f.model.trim() } : {}),
    ...(f.effort ? { effort: f.effort } : {}),
    allow_fallback: f.allow_fallback,
  });
}

/** Whether two form states send the same profile. */
export function sameProfile(a: RunProfileForm, b: RunProfileForm): boolean {
  return JSON.stringify(profileBody(a)) === JSON.stringify(profileBody(b));
}

/** The provider an account choice means: `provider:<p>`, or the named account's; null for none or unknown. */
export function profileProvider(account: string, accounts: readonly ProfileAccount[]): Provider | null {
  const a = account.trim();
  if (!a) return null;
  return runProfileProvider(a) ?? accounts.find((x) => x.name === a)?.provider ?? null;
}

/** Efforts offered for a provider; without one every effort either provider takes (the master checks it). */
export function profileEfforts(provider: Provider | null): readonly Effort[] {
  if (provider) return PROVIDER_EFFORTS[provider];
  return EFFORTS.filter((e) => PROVIDERS.some((p) => PROVIDER_EFFORTS[p].includes(e)));
}

/**
 * A new account choice: a model of another provider (by the catalog) and an effort the new provider refuses are
 * dropped, so the profile stays one the master accepts.
 */
export function withAccount(
  f: RunProfileForm,
  account: string,
  accounts: readonly ProfileAccount[],
  catalog: readonly CatalogModel[] = MODEL_CATALOG,
): RunProfileForm {
  const provider = profileProvider(account, accounts);
  const model = findModel(f.model, null, catalog);
  return {
    ...f,
    account,
    model: provider && model && model.provider !== provider ? '' : f.model,
    effort: f.effort && !profileEfforts(provider).includes(f.effort) ? '' : f.effort,
  };
}

/** How an account choice reads: the account's name, or "any Claude" for `provider:claude`. */
export function accountText(account: string): string {
  const p = runProfileProvider(account);
  return p ? `any ${PROVIDER_NAMES[p]}` : account;
}

/**
 * The badge's short text: account (a provider choice as just "Claude") · model (its alias) · effort; "fallback allowed"
 * when only that is set. The title says it in full.
 */
export function profileText(p: RunProfile): string {
  const model = p.model ? (findModel(p.model)?.aliases[0] ?? p.model) : null;
  const provider = p.account ? runProfileProvider(p.account) : null;
  const account = provider ? PROVIDER_NAMES[provider] : (p.account ?? null);
  const parts = [account, model, p.effort ?? null].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'fallback allowed';
}

/** The badge's long text (title / accessible name). */
export function profileTitle(p: RunProfile): string {
  const parts = [
    p.account ? `account ${accountText(p.account)}` : null,
    p.model ? `model ${p.model}` : null,
    p.effort ? `effort ${p.effort}` : null,
    p.allow_fallback ? 'may fall back to another account' : null,
  ].filter(Boolean);
  return `Run profile: ${parts.join(', ')}`;
}
