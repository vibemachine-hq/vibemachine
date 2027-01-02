/**
 * The repository settings every git host's provider maps (VM-3190), as one sequence on one repo: read, change, refuse,
 * CI variables and secrets, remove. It runs on recorded exchanges in the gate and live against a throwaway host.
 */
import { REPO_SETTING_KEYS, type GitProvider, type RepoSettingChanges, type RepoSettingKey } from '@vibem/shared';
import { expect, it } from 'vitest';

/** The CI secret's values: made up; a recording scrubs them like credentials. */
export const CI_SECRET_VALUES = {
  ci_secret: 'contract-ci-value-one', // secret-scan: allow (fake)
  ci_secret_2: 'contract-ci-value-two', // secret-scan: allow (fake)
};

export const SETTINGS_REPO = 'vibem-settings-it';

export interface RepoSettingsSubject {
  git: GitProvider;
  /** After the sequence: saves the recording, or checks that the whole fixture was used. */
  done?: () => void;
}

export interface RepoSettingsContract {
  /** The repo {@link SETTINGS_REPO} exists and is private, without variables and secrets. */
  setup: () => Promise<RepoSettingsSubject> | RepoSettingsSubject;
  cleanup?: () => Promise<unknown>;
  unsupported: RepoSettingKey[];
  /** One that differs from a new repo's value for every supported setting but the variables and secrets. */
  changes: RepoSettingChanges;
  /** A change the host (or its adapter) refuses, and the words that say why. */
  refused: { changes: RepoSettingChanges; setting: RepoSettingKey; reason: RegExp };
}

/** What a host has and refuses; the sequence checks every setting of the model against it. */
export type HostSettings = Pick<RepoSettingsContract, 'unsupported' | 'changes' | 'refused'>;

export async function runSettingsSequence(git: GitProvider, c: HostSettings): Promise<void> {
  const read = async (only?: RepoSettingKey[]) => {
    const states = (await git.repoSettings!(SETTINGS_REPO, only))!;
    return new Map(states.map((s) => [s.setting, s]));
  };
  const change = (changes: RepoSettingChanges) => git.changeRepoSettings!(SETTINGS_REPO, changes);

  const before = await read();
  expect([...before.keys()].sort()).toEqual([...REPO_SETTING_KEYS].sort());
  const inState = (state: string) => [...before.values()].filter((s) => s.state === state);
  expect(
    inState('unsupported')
      .map((s) => s.setting)
      .sort(),
  ).toEqual([...c.unsupported].sort());
  for (const s of inState('unsupported')) expect(s.reason).toBeTruthy();
  expect(inState('unreadable')).toEqual([]);
  expect(before.get('visibility')!.value).toBe('private');
  expect(before.get('variables')!.value).toEqual({});
  expect(before.get('secrets')!.value).toEqual([]);
  // Every supported setting is really changed, or the test would prove nothing for it.
  const changed = Object.keys(c.changes) as RepoSettingKey[];
  expect([...changed, 'variables', 'secrets'].sort()).toEqual(
    inState('ok')
      .map((s) => s.setting)
      .sort(),
  );
  for (const k of changed) expect(before.get(k)!.value, k).not.toEqual(c.changes[k]);

  expect(await change(c.changes)).toEqual([]);
  const after = await read();
  for (const k of changed) expect(after.get(k)!.value, k).toEqual(c.changes[k]);

  // What is refused is named with its reason; the rest of the same change is applied.
  const failures = await change({ ...c.refused.changes, description: 'After a refusal' });
  expect(failures).toEqual([
    { setting: c.refused.setting, outcome: 'refused', reason: expect.stringMatching(c.refused.reason) as string },
  ]);
  expect((await read(['description'])).get('description')!.value).toBe('After a refusal');

  const { ci_secret, ci_secret_2 } = CI_SECRET_VALUES;
  const entries = async () => {
    const states = await read(['variables', 'secrets']);
    expect(JSON.stringify([...states.values()])).not.toMatch(/contract-ci-value/);
    return [states.get('variables')!.value, states.get('secrets')!.value];
  };
  expect(
    await change({
      variables: { REGION: 'eu', STAGE: 'test' },
      secrets: { DEPLOY_KEY: ci_secret, OLD: ci_secret },
    }),
  ).toEqual([]);
  expect(await entries()).toEqual([{ REGION: 'eu', STAGE: 'test' }, ['DEPLOY_KEY', 'OLD']]);
  expect(
    await change({ variables: { REGION: 'us', STAGE: null }, secrets: { DEPLOY_KEY: ci_secret_2, OLD: null } }),
  ).toEqual([]);
  expect(await entries()).toEqual([{ REGION: 'us' }, ['DEPLOY_KEY']]);

  expect(await git.repoSettings!(`${SETTINGS_REPO}-none`)).toBeNull();
}

export function describeRepoSettingsContract(title: string, c: RepoSettingsContract): void {
  it(`${title}: reads, changes and refuses setting by setting, and keeps secrets to itself`, async () => {
    try {
      const { git, done } = await c.setup();
      await runSettingsSequence(git, c);
      done?.();
    } finally {
      await c.cleanup?.();
    }
  }, 60_000);
}
