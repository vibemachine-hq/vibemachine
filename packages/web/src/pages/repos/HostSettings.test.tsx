// Repository settings on the repo page (VM-3192): what a draft sends, and the states of the section, form and lists.
import type { Repo, RepoSettingsResult, RepoSettingState, RepoSettingsView } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { ME_KEY } from '../../auth/AuthGate.js';
import { renderInMode } from '../../ui/renderModes.js';
import { ChangeList, HostSettings, hostSettingsKey, SettingsForm } from './HostSettings.js';
import { draftChange, draftLeft, makesPublic, parseTopics, resultLine, toApply, withoutValue } from './hostSettings.js';

const ok = (setting: RepoSettingState['setting'], value: RepoSettingState['value']): RepoSettingState => ({
  setting,
  state: 'ok',
  value,
  reason: null,
});
const none = (setting: RepoSettingState['setting'], state: 'unsupported' | 'unreadable', reason: string) =>
  ({ setting, state, value: null, reason }) satisfies RepoSettingState;

const settings: RepoSettingState[] = [
  ok('description', 'A shop'),
  ok('homepage', ''),
  ok('topics', ['cart', 'shop']),
  ok('visibility', 'private'),
  ok('issues', true),
  none('wiki', 'unsupported', 'no wiki here'),
  none('discussions', 'unsupported', 'no wiki here'),
  none('squash_merge', 'unreadable', 'needs an admin'),
];
const view = (over: Partial<RepoSettingsView> = {}): RepoSettingsView => ({
  repo: 'shop',
  provider: 'github',
  remote_name: 'shop',
  settings,
  ...over,
});
type Item = RepoSettingsResult['items'][number];
const item = (over: Partial<Item>): Item => ({
  setting: 'description',
  name: null,
  outcome: 'would_change',
  from: 'A shop',
  to: 'The shop',
  reason: null,
  ...over,
});

describe('the change a draft stands for', () => {
  it('names only what differs from the host', () => {
    expect(draftChange(settings, {}).settings).toEqual({});
    expect(
      draftChange(settings, { description: ' A shop ', topics: 'Shop cart,shop', issues: true, visibility: 'public' }),
    ).toEqual({ settings: { visibility: 'public' }, problems: {} });
    expect(draftChange(settings, { description: '', topics: '', issues: false }).settings).toEqual({
      description: '',
      topics: [],
      issues: false,
    });
  });

  it('leaves unsupported ones out, and sends one not shown only when it was given a value', () => {
    expect(draftChange(settings, { wiki: true, squash_merge: undefined }).settings).toEqual({});
    expect(draftChange(settings, { squash_merge: false }).settings).toEqual({ squash_merge: false });
    expect(draftChange([none('topics', 'unreadable', 'x')], { topics: ' ' }).settings).toEqual({});
  });

  it('says what is wrong with a field', () => {
    expect(draftChange(settings, { homepage: 'example.com' }).problems.homepage).toContain('http(s)');
    expect(draftChange(settings, { topics: 'ok, c++' }).problems.topics).toContain('"c++"');
    const many = Array.from({ length: 21 }, (_, i) => `t${i}`).join(' ');
    expect(draftChange(settings, { topics: many }).problems.topics).toContain('these are 21');
    expect(parseTopics(' b, a\nB ')).toEqual(['a', 'b']);
  });

  it('applies exactly what the review showed as a change', () => {
    const items = [
      item({}),
      item({ setting: 'issues', outcome: 'unchanged', from: true, to: true }),
      item({ setting: 'wiki', outcome: 'unsupported', from: null, to: true }),
      item({ setting: 'visibility', from: 'private', to: 'public' }),
    ];
    expect(toApply(items)).toEqual({ description: 'The shop', visibility: 'public' });
    expect(makesPublic(items)).toBe(true);
    expect(makesPublic([item({ setting: 'visibility', outcome: 'unchanged', to: 'public' })])).toBe(false);
  });

  it('keeps what was not applied for another try', () => {
    const items = [item({ outcome: 'applied' }), item({ setting: 'wiki', outcome: 'refused', from: false, to: true })];
    expect(draftLeft({ description: 'The shop', wiki: true }, items)).toEqual({ wiki: true });
    expect(resultLine(items)).toBe('1 setting applied, 1 not. The reason is below.');
    expect(resultLine(items.slice(0, 1))).toBe('1 setting applied.');
    expect(resultLine(items.slice(1))).toBe('Nothing applied, 1 not. The reason is below.');
  });

  it('groups settings without a value by their reason', () => {
    expect(withoutValue(settings).map((g) => g.settings)).toEqual([['wiki', 'discussions'], ['squash_merge']]);
  });
});

describe('Repository settings of a repo', () => {
  const repo = (over: Partial<Repo> = {}) =>
    ({
      id: 'R1',
      name: 'shop',
      role: 'code',
      remote: 'https://git.example.com/me/shop.git',
      provider_access: true,
      ...over,
    }) as unknown as Repo;
  const show = (r: Repo, data?: RepoSettingsView, scope = 'owner') =>
    renderInMode(<HostSettings project={{ id: 'P1' }} repo={r} />, 'simple', {
      seed: (c) => {
        c.setQueryData(ME_KEY, { scope });
        if (data) c.setQueryData([...hostSettingsKey('P1', r.id), r.remote], data);
      },
    });

  it('filled: values, and the reason of each one without', () => {
    const html = show(repo(), view());
    for (const s of ['shop on GitHub', 'A shop', 'cart, shop', 'private', 'Edit settings…']) expect(html).toContain(s);
    expect(html).toMatch(/Wiki, Discussions<\/span>: not supported \(no wiki here\)/);
    expect(html).toMatch(/Squash merging<\/span>: not shown \(needs an admin\)/);
  });

  it('CI permissions, variables, secret names and rulesets in words (VM-3189)', () => {
    const html = show(
      repo(),
      view({
        settings: [
          ok('ci_enabled', true),
          ok('ci_allowed_actions', 'local_only'),
          ok('variables', { REGION: 'eu' }),
          ok('secrets', ['TOKEN']),
          ok('rulesets', [{ name: 'main', target: 'branch', enforcement: 'disabled', rules: [] }]),
        ],
      }),
    );
    for (const s of ['owner&#x27;s', 'REGION = eu', 'TOKEN', 'main (branch, disabled)']) expect(html).toContain(s);
    expect(html).not.toContain('[object');
  });

  it('a host without any of them says so once and offers no edit', () => {
    const html = show(
      repo(),
      view({ provider: 'gitea', settings: settings.map((s) => none(s.setting, 'unsupported', 'x')) }),
    );
    expect(html).toContain('cannot read or change repository settings on Gitea');
    expect(html).not.toContain('Edit settings');
    expect(html).not.toContain('not supported (');
  });

  it('loading; nothing for a repo the host does not serve', () => {
    expect(show(repo())).toContain('Asking the git host…');
    expect(show(repo({ provider_access: false }))).toBe('');
    expect(show(repo({ remote: '' }))).toBe('');
  });

  it('only the owner edits, and never a reference repo', () => {
    expect(show(repo(), view(), 'controller:shop')).toContain('Only the owner can do this.');
    const reference = show(repo({ role: 'reference' }), view());
    expect(reference).toContain('A reference repo is only read.');
    expect(reference).not.toContain('Edit settings');
  });

  it('the form has no field for an unsupported setting and no box for one not shown', () => {
    const html = renderInMode(
      <SettingsForm
        view={view()}
        draft={{}}
        problems={{ homepage: 'An http(s) address.' }}
        onChange={() => undefined}
      />,
      'simple',
    );
    expect(html.match(/type="checkbox"/g)).toHaveLength(1);
    expect(html).toContain('Not shown; leave it');
    expect(html).toMatch(/aria-invalid="true"[^>]*aria-describedby="[^"]*homepage-hint"/);
  });

  it('the lists show the difference, each outcome and its reason', () => {
    const html = renderInMode(
      <ChangeList
        intro="x"
        items={[
          item({ outcome: 'refused', reason: 'the plan does not allow it' }),
          item({ setting: 'topics', outcome: 'applied', from: ['a', 'b'], to: ['b', 'c'] }),
          item({ setting: 'issues', outcome: 'failed', from: null, to: false, reason: 'timeout' }),
        ]}
      />,
      'simple',
    );
    for (const s of ['refused', 'the plan does not allow it', 'applied', 'Remove: a', 'Add: c', 'no clear answer'])
      expect(html).toContain(s);
    expect(html).toContain('not shown');
  });
});
