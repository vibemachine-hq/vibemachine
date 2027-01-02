// Repository settings on the repo page (VM-3192): what a draft sends, and the states of the section, form and lists.
import type { Repo, RepoSettingsResult, RepoSettingState, RepoSettingsView } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { ME_KEY } from '../../auth/AuthGate.js';
import { renderInMode } from '../../ui/renderModes.js';
import { ChangeList, HostSettings, hostSettingsKey, SettingsForm } from './HostSettings.js';
import {
  addRulesets,
  draftChange,
  draftLeft,
  itemLabel,
  makesPublic,
  parseRulesets,
  parseTopics,
  resultLine,
  rulesetDiff,
  toApply,
  withoutValue,
} from './hostSettings.js';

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
    expect(toApply(items, {})).toEqual({ description: 'The shop', visibility: 'public' });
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

describe('CI settings and rulesets in a draft (VM-3198)', () => {
  const main = {
    name: 'main',
    target: 'branch' as const,
    enforcement: 'active' as const,
    conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
    rules: [{ type: 'deletion' }, { type: 'pull_request', parameters: { required_approving_review_count: 1 } }],
  };
  const ci: RepoSettingState[] = [
    ok('ci_allowed_actions', 'all'),
    none('ci_allowed_patterns', 'unreadable', 'only while selected'),
    ok('variables', { REGION: 'eu', OLD: '1' }),
    ok('secrets', ['TOKEN', 'KEY']),
    ok('rulesets', [main]),
  ];

  it('names only the entries that change; a vault secret goes by its name', () => {
    const change = draftChange(ci, {
      variables: [
        { name: 'REGION', value: 'eu' },
        { name: 'OLD', value: null },
        { name: ' stage ', value: '', added: true },
        { name: '', value: '', added: true },
      ],
      secrets: [
        { name: 'TOKEN', value: 'SHOP_TOKEN' },
        { name: 'KEY', value: null },
      ],
    });
    expect(change).toEqual({
      settings: { variables: { OLD: null, STAGE: '' }, secrets: { TOKEN: { secret: 'SHOP_TOKEN' }, KEY: null } },
      problems: {},
    });
  });

  it('says what is wrong with an entry', () => {
    const problem = (name: string, value = 'x') =>
      draftChange(ci, {
        secrets: [
          { name: 'KEY', value: 'A' },
          { name, value, added: true },
        ],
      }).problems.secrets;
    expect(problem('NEW')).toBeUndefined();
    expect(problem('1A')).toContain('"1A" is no name');
    expect(problem('key')).toBe('KEY is here twice.');
    expect(problem('NEW', '')).toBe('NEW: choose a secret of the vault.');
    expect(problem('')).toBe('A new entry needs a name.');
  });

  it('sends the list of selected actions only while those are allowed', () => {
    const draft = { ci_allowed_patterns: 'b/*\n\n a/x@v1 ' };
    expect(draftChange(ci, draft).settings).toEqual({});
    expect(draftChange(ci, { ...draft, ci_allowed_actions: 'selected' }).settings).toEqual({
      ci_allowed_actions: 'selected',
      ci_allowed_patterns: ['a/x@v1', 'b/*'],
    });
  });

  it('switches a ruleset off without naming its bypass list and conditions; an import of it wins', () => {
    const off = { enforcement: { main: 'disabled' as const }, imported: [] };
    expect(draftChange(ci, { rulesets: off }).settings).toEqual({
      rulesets: [{ name: 'main', target: 'branch', enforcement: 'disabled', rules: main.rules }],
    });
    expect(draftChange(ci, { rulesets: { enforcement: { main: 'active' }, imported: [] } }).settings).toEqual({});
    const file = { ...main, rules: [] };
    expect(draftChange(ci, { rulesets: { ...off, imported: [file] } }).settings).toEqual({ rulesets: [file] });
  });

  it('reads one ruleset or a list from a file, the later one of a name counts', () => {
    expect(parseRulesets(JSON.stringify({ ...main, id: 7 }))).toHaveLength(1);
    expect(addRulesets([main], parseRulesets(JSON.stringify([{ ...main, rules: [] }])))).toEqual([
      { ...main, rules: [] },
    ]);
    expect(() => parseRulesets('{')).toThrow('no JSON');
    for (const text of ['[]', 'null', '{"name":"x"}']) expect(() => parseRulesets(text)).toThrow('No ruleset');
  });

  it('a ruleset change in words, and nothing for what stays', () => {
    const to = {
      ...main,
      enforcement: 'disabled' as const,
      rules: [
        { type: 'pull_request', parameters: { required_approving_review_count: 2, dismiss_stale: false } },
        { type: 'creation' },
      ],
    };
    expect(rulesetDiff(main, to)).toEqual([
      'Enforcement: active → off',
      'pull request, required approving review count: 1 → 2',
      'Add rule: creation',
      'Remove rule: deletion',
    ]);
    expect(rulesetDiff(main, main)).toEqual([]);
    expect(rulesetDiff(null, main)[0]).toBe('New, for branches');
  });

  it('applies and keeps entries by setting and name', () => {
    const items = [
      item({ setting: 'variables', name: 'A', from: null, to: '1' }),
      item({ setting: 'secrets', name: 'A', from: 'set', to: 'replaced' }),
      item({ setting: 'secrets', name: 'B', from: 'set', to: 'not set' }),
      item({ setting: 'variables', name: 'C', from: '1', to: '1', outcome: 'unchanged' }),
      item({ setting: 'rulesets', name: 'main', from: null, to: main }),
    ];
    expect(items.map(itemLabel).slice(0, 2)).toEqual(['CI variable A', 'CI secret A']);
    expect(toApply(items, { secrets: { A: { secret: 'SHOP_TOKEN' }, B: null } })).toEqual({
      variables: { A: '1' },
      secrets: { A: { secret: 'SHOP_TOKEN' }, B: null },
      rulesets: [main],
    });
    const results = items.map((i, n) => ({ ...i, outcome: n === 1 ? ('refused' as const) : ('applied' as const) }));
    expect(
      draftLeft(
        {
          description: 'x',
          variables: [{ name: 'a', value: '1', added: true }],
          secrets: [
            { name: 'a', value: 'SHOP_TOKEN', added: true },
            { name: 'B', value: null },
          ],
          rulesets: { enforcement: {}, imported: [main] },
        },
        results,
      ),
    ).toEqual({
      variables: [],
      secrets: [{ name: 'a', value: 'SHOP_TOKEN', added: true }],
      rulesets: { enforcement: {}, imported: [] },
    });
  });

  it('the form shows the entries, the lists say set and replaced, never a value', () => {
    const form = renderInMode(
      <SettingsForm
        view={view({ settings: ci })}
        draft={{ variables: [{ name: 'OLD', value: null }] }}
        problems={{}}
        projectId="P1"
        onChange={() => undefined}
      />,
      'simple',
    );
    for (const s of ['REGION', 'Will be removed', 'Remove TOKEN', 'Enforcement of main', 'Import JSON'])
      expect(form).toContain(s);
    expect(form).not.toContain('Allowed action names</label>');
    expect(form).toMatch(/CI variables<span[^>]*> \d/);
    // Entries the host does not show are not "0".
    const hidden = renderInMode(
      <SettingsForm
        view={view({ settings: [none('variables', 'unreadable', 'needs an admin')] })}
        draft={{}}
        problems={{}}
        projectId="P1"
        onChange={() => undefined}
      />,
      'simple',
    );
    expect(hidden).toContain('CI variables</summary>');
    const list = renderInMode(
      <ChangeList
        intro="x"
        items={[
          item({ setting: 'secrets', name: 'TOKEN', from: 'set', to: 'replaced' }),
          item({ setting: 'variables', name: 'OLD', from: '1', to: null }),
          item({ setting: 'variables', name: 'NEW', from: null, to: '' }),
        ]}
      />,
      'simple',
    );
    for (const s of ['CI secret TOKEN', 'replaced', 'removed', 'not set', 'empty']) expect(list).toContain(s);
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
        projectId="P1"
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
