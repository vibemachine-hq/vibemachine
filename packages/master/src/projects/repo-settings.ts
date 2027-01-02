/**
 * Settings of a project's repo at its git host (VM-3118): read, compared and changed through the provider's settings
 * calls with the credential of the integration that hosts it. Only repos that host serves for the project
 * (`provider_access`): another remote's settings are not this project's to change.
 */
import {
  REPO_SETTING_KEYS,
  type Project,
  type Repo,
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
import { providerHttpError } from './service.js';

type SettingsGit = GitProvider & Required<Pick<GitProvider, 'repoSettings' | 'changeRepoSettings'>>;

export class RepoSettingsService {
  constructor(
    private readonly opts: {
      /** The provider hosting a repo (`RepoService.providerOf`). */
      git: (repo: Repo) => GitProvider;
      events?: Pick<EventBus, 'publish'>;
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
    // Topics are a set: sorted, as the providers report them.
    const wanted = given.topics ? { ...given, topics: [...new Set(given.topics)].sort() } : given;
    const { git, name } = await this.hosted(repo);
    const states = new Map((await this.states(git, name)).map((s) => [s.setting, s]));
    const items = REPO_SETTING_KEYS.filter((k) => wanted[k] !== undefined).map(
      (setting): RepoSettingsResult['items'][number] => {
        const now = states.get(setting)!;
        const to = wanted[setting]!;
        const item = { setting, from: now.value, to, reason: null };
        if (now.state === 'unsupported') return { ...item, outcome: 'unsupported', reason: now.reason };
        if (now.state === 'ok' && same(now.value!, to)) return { ...item, outcome: 'unchanged' };
        // An unreadable one is sent: the host may take what it does not show.
        return { ...item, outcome: 'would_change', reason: now.reason };
      },
    );
    const changes = items.filter((i) => i.outcome === 'would_change');
    if (!opts.dryRun && changes.length) {
      const failures = await this.ask(() =>
        (git as SettingsGit).changeRepoSettings(
          name,
          Object.fromEntries(changes.map((i) => [i.setting, i.to])) as RepoSettings,
        ),
      );
      const failed = new Map(failures.map((f) => [f.setting, f]));
      for (const item of changes) {
        const f = failed.get(item.setting);
        item.outcome = f?.outcome ?? 'applied';
        item.reason = f?.reason ?? null;
      }
      this.report(project, repo, items, opts.actor);
    }
    return { repo: repo.name, provider: git.name, remote_name: name, dry_run: opts.dryRun, items };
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
        .map((i) => (i.outcome === 'failed' ? `${i.setting}: no clear answer` : i.setting))
        .join(', ')})`,
      data: {
        repo_id: repo.id,
        repo: repo.name,
        changes: done.map(({ setting, outcome, from, to }) => ({ setting, outcome, from, to })),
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
  private async states(git: GitProvider, name: string): Promise<RepoSettingState[]> {
    const known = git.repoSettings && git.changeRepoSettings ? await this.ask(() => git.repoSettings!(name)) : [];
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

  private async ask<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw providerHttpError(err);
    }
  }
}

const same = (a: RepoSettingValue, b: RepoSettingValue) => JSON.stringify(a) === JSON.stringify(b);
