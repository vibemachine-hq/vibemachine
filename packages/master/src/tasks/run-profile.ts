/**
 * Write-time checks of a task's or lane's run profile (VM-1910): the account must exist (or `provider:<p>` name a
 * provider), and a model or effort must fit the provider the account runs. Unknown model names (custom or future
 * models, `modelProvider` → null) are taken as they are; the run checks them.
 */
import {
  modelProvider,
  normalizeRunProfile,
  PROVIDER_EFFORTS,
  providerName,
  runProfileProvider,
  RUN_PROFILE_PROVIDER_PREFIX,
  type Provider,
  type RunProfile,
  type RunProfileInput,
} from '@vibem/shared';
import { HttpError } from '../errors.js';

/** What the check needs of the accounts: the provider of an account by name. */
export interface RunProfileAccounts {
  getByName(name: string): { provider: Provider } | undefined;
}

function invalid(field: string, key: string, message: string): HttpError {
  return new HttpError(400, 'validation_failed', `invalid ${field}: ${message}`, [
    { path: `body.${field}.${key}`, message },
  ]);
}

/**
 * The profile to store (normalized; null when it sets nothing), or 400 `validation_failed` naming the path
 * (`body.run_profile.account|model|effort`). `field` names the body field in messages.
 */
export function checkRunProfile(
  input: RunProfileInput | null | undefined,
  accounts: RunProfileAccounts,
  field = 'run_profile',
): RunProfile | null {
  const profile = normalizeRunProfile(input);
  if (!profile) return null;
  let provider: Provider | null = null;
  if (profile.account !== undefined) {
    if (profile.account.startsWith(RUN_PROFILE_PROVIDER_PREFIX)) {
      provider = runProfileProvider(profile.account);
      if (!provider) throw invalid(field, 'account', `unknown provider in ${profile.account}`);
    } else {
      const account = accounts.getByName(profile.account);
      if (!account) throw invalid(field, 'account', `no account named ${profile.account}`);
      provider = account.provider;
    }
  }
  const byModel = profile.model !== undefined ? modelProvider(profile.model) : null;
  if (provider && byModel && byModel !== provider) {
    throw invalid(
      field,
      'model',
      `${profile.model} is a ${providerName(byModel)} model; ${profile.account} runs ${providerName(provider)}`,
    );
  }
  // Without an account the model's provider (when evident) decides which efforts fit.
  const effortProvider = provider ?? byModel;
  if (profile.effort !== undefined && effortProvider) {
    const accepted = PROVIDER_EFFORTS[effortProvider];
    if (!accepted.includes(profile.effort)) {
      throw invalid(
        field,
        'effort',
        `${providerName(effortProvider)} does not accept effort ${profile.effort} (one of ${accepted.join(', ')})`,
      );
    }
  }
  return profile;
}
