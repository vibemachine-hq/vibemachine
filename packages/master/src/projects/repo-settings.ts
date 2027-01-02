/**
 * Settings of a project's repo at its git host (VM-3118): read, compared and changed through the provider's settings
 * calls with the credential of the integration that hosts it. Only repos that host serves for the project
 * (`provider_access`): another remote's settings are not this project's to change.
 */
import {
  maskValues,
  REPO_SETTING_KEYS,
  type Project,
  type Repo,
  type RepoRulesetSpec,
  type RepoSettingChanges,
  type RepoSettingKey,
  type RepoSettings,
  type RepoSettingsResult,
  type RepoSettingState,
  type RepoSettingsView,
  type RepoSettingValue,
} from '@vibem/shared';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/bus.js';
import type { GitProvider } from '../git/index.js';
import { isSshRemote, providerRepoName, providerRepoNameSsh } from '../git/protect.js';
import { completeRuleset, sameRuleset } from '../git/repo-rulesets.js';
import type { SecretVault } from '../secrets/index.js';
import { providerHttpError } from './service.js';

type SettingsGit = GitProvider & Required<Pick<GitProvider, 'repoSettings' | 'changeRepoSettings'>>;

export class RepoSettingsService {
  constructor(
    private readonly opts: {
      /** The provider hosting a repo (`RepoService.providerOf`). */
      git: (repo: Repo) => GitProvider;
      events?: Pick<EventBus, 'publish'>;
      /** Source of CI secrets; without it they are refused. */
      vault?: Pick<SecretVault, 'get' | 'refProblem' | 'resolve'>;
    },
  ) {}

  async read(repo: Repo): Promise<RepoSettingsView> {
    const { git, name } = await this.hosted(repo);
    return { repo: repo.name, provider: git.name, remote_name: name, settings: await this.states(git, name) };
  }

  /** Compares and, unless `dryRun`, sends only what differs. What the host refuses does not stop the rest. */
  async change(
    project: Project,
    repo: Repo,
    given: RepoSettings,
    opts: { dryRun: boolean; actor: string },
  ): Promise<RepoSettingsResult> {
    if (!opts.dryRun && repo.role === 'reference') {
      throw new HttpError(409, 'conflict', `${repo.name} is a reference repo: its settings are only read`);
    }
    for (const [name, from] of Object.entries(given.secrets ?? {})) if (from) this.checkSecret(project, name, from);
    const { git, name } = await this.hosted(repo);
    const keys = REPO_SETTING_KEYS.filter((k) => given[k] !== undefined);
    const states = new Map((await this.states(git, name, keys)).map((s) => [s.setting, s]));
    const items = keys.flatMap((setting) => compare(given, states.get(setting)!));
    const changes = items.filter((i) => i.outcome === 'would_change');
    if (!opts.dryRun && changes.length) {
      const wanted: RepoSettingChanges = {};
      const values: string[] = [];
      for (const { setting, name: entry, to } of changes) {
        if (setting === 'variables') (wanted.variables ??= {})[entry!] = to as string | null;
        else if (setting === 'rulesets') (wanted.rulesets ??= []).push(to as RepoRulesetSpec);
        else if (setting === 'secrets') {
          const from = given.secrets![entry!];
          const value = from ? await this.secretValue(project, from.secret) : null;
          if (value !== null) values.push(value);
          (wanted.secrets ??= {})[entry!] = value;
        } else Object.assign(wanted, { [setting]: to });
      }
      const failures = await this.ask(() => (git as SettingsGit).changeRepoSettings(name, wanted), values);
      const failed = new Map(failures.map((f) => [`${f.setting}:${f.name ?? ''}`, f]));
      for (const item of changes) {
        const f = failed.get(`${item.setting}:${item.name ?? ''}`);
        item.outcome = f?.outcome ?? 'applied';
        item.reason = f ? masked(f.reason, values) : null;
      }
      this.report(project, repo, items, opts.actor);
    }
    return { repo: repo.name, provider: git.name, remote_name: name, dry_run: opts.dryRun, items };
  }

  /**
   * A CI secret's source must be there and open to this project, before anything is sent. The message does not repeat the
   * given name: it may be a value pasted by mistake.
   */
  private checkSecret(project: Project, name: string, { secret }: { secret: string }): void {
    const refuse = (status: 400 | 403, code: 'validation_failed' | 'forbidden', why: string) =>
      new HttpError(status, code, `CI secret ${name}: ${why}`);
    const vault = this.opts.vault;
    if (!vault) throw new HttpError(503, 'unavailable', 'this master has no secrets vault');
    if (vault.refProblem(secret)) throw refuse(400, 'validation_failed', 'the vault has no secret of the given name');
    const meta = vault.get(secret);
    if (meta?.project_ids.length && !meta.project_ids.includes(project.id))
      throw refuse(403, 'forbidden', 'the given secret of the vault is not available to this project');
  }

  /** {@link checkSecret} has checked the scope of a vault secret; an external ref has that of its integration. */
  private secretValue(project: Project, secret: string): Promise<string> {
    const vault = this.opts.vault!;
    return vault.resolve(secret, { projectId: vault.get(secret) ? null : project.id });
  }

  private report(project: Project, repo: Repo, items: RepoSettingsResult['items'], actor: string): void {
    // A change without a clear answer may have been made: it belongs in the log too.
    const done = items.filter((i) => i.outcome === 'applied' || i.outcome === 'failed');
    if (!done.length) return;
    this.opts.events?.publish({
      type: 'repo.settings_changed',
      project_id: project.id,
      actor,
      summary: `settings of repo ${repo.name} of ${project.name} changed at its host (${done
        .map((i) => `${i.setting}${i.name ? ` ${i.name}` : ''}${i.outcome === 'failed' ? ': no clear answer' : ''}`)
        .join(', ')})`,
      data: {
        repo_id: repo.id,
        repo: repo.name,
        changes: done.map(({ setting, name, outcome, from, to }) => ({
          setting,
          name,
          outcome,
          from: short(from),
          to: short(to),
        })),
      },
    });
  }

  private async hosted(repo: Repo): Promise<{ git: GitProvider; name: string }> {
    const git = this.opts.git(repo);
    const refuse = () =>
      new HttpError(409, 'conflict', `${repo.name} is not a repo the git provider hosts for this project`);
    if (!repo.provider_access || !repo.remote) throw refuse();
    const name = await this.ask(() =>
      isSshRemote(repo.remote) ? providerRepoNameSsh(git, repo.remote) : providerRepoName(git, repo.remote),
    );
    if (!name) throw refuse();
    return { git, name };
  }

  /** Every setting of the model; a provider without settings calls supports none. */
  private async states(git: GitProvider, name: string, only?: RepoSettingKey[]): Promise<RepoSettingState[]> {
    const known = git.repoSettings && git.changeRepoSettings ? await this.ask(() => git.repoSettings!(name, only)) : [];
    if (!known) throw HttpError.notFound(`the repo ${name} does not exist at its git host`);
    const by = new Map<RepoSettingKey, RepoSettingState>(known.map((s) => [s.setting, s]));
    return REPO_SETTING_KEYS.map(
      (setting) =>
        by.get(setting) ?? {
          setting,
          state: 'unsupported',
          value: null,
          reason: `not available through VibeMachine for ${git.name}`,
        },
    );
  }

  /** `secrets`: values the call sends, kept out of its error. */
  private async ask<T>(fn: () => Promise<T>, secrets: string[] = []): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof Error) err.message = masked(err.message, secrets);
      throw providerHttpError(err);
    }
  }
}

type Item = RepoSettingsResult['items'][number];

/** One item per setting; of variables, secrets and rulesets one per entry. */
function compare(given: RepoSettings, now: RepoSettingState): Item[] {
  const { setting } = now;
  const item = (name: string | null, from: Item['from'], to: Item['to'], unchanged: boolean): Item => {
    const base = { setting, name, from, to, reason: null };
    if (now.state === 'unsupported') return { ...base, outcome: 'unsupported', reason: now.reason };
    if (now.state === 'ok' && unchanged) return { ...base, outcome: 'unchanged' };
    // An unreadable one is sent: the host may take what it does not show.
    return { ...base, outcome: 'would_change', reason: now.reason };
  };
  if (setting === 'variables') {
    const have = (now.value ?? {}) as Record<string, string>;
    return Object.entries(given.variables!).map(([name, to]) => {
      const from = have[name] ?? null;
      return item(name, from, to, from === to);
    });
  }
  if (setting === 'secrets') {
    const have = now.value as string[] | null;
    return Object.entries(given.secrets!).map(([name, to]) => {
      const set = have?.includes(name);
      // Nobody can tell whether the host has this value already: a secret that is set is always sent again.
      return item(name, have && (set ? 'set' : 'not set'), to ? (set ? 'replaced' : 'set') : 'not set', !to && !set);
    });
  }
  if (setting === 'rulesets') {
    const have = new Map(((now.value ?? []) as RepoRulesetSpec[]).map((r) => [r.name, r]));
    return given.rulesets!.map((r) => {
      const from = have.get(r.name);
      const to = completeRuleset(r, from);
      return item(r.name, from ?? null, to, !!from && sameRuleset(from, to));
    });
  }
  // These lists are sets: sorted, as the providers report them.
  const value = given[setting]!;
  const to = Array.isArray(value) ? [...new Set(value)].sort() : value;
  return [item(null, now.value, to, now.value !== null && same(now.value, to))];
}

const masked = (text: string, secrets: string[]) => maskValues(text, secrets, { minLength: 1 });
/** The event log keeps the start of a long variable. */
const short = (v: RepoSettingValue | null) => (typeof v === 'string' && v.length > 500 ? `${v.slice(0, 500)}…` : v);
const same = (a: RepoSettingValue, b: RepoSettingValue) => JSON.stringify(a) === JSON.stringify(b);
