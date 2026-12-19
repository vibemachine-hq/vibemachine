// Run profile pickers and badge (VM-1913): form ↔ profile, the provider an account choice means, the efforts and models
// it allows, the badge text and the rendered pickers.
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RunProfileBadge, RunProfileFields } from './RunProfile.js';
import {
  EMPTY_PROFILE,
  profileBody,
  profileEfforts,
  profileFormOf,
  profileProvider,
  profileText,
  profileTitle,
  sameProfile,
  withAccount,
} from './runProfileModel.js';

const accounts = [
  { name: 'work-claude', provider: 'claude' as const },
  { name: 'team-codex', provider: 'codex' as const },
];

describe('run profile form (VM-1913)', () => {
  it('sends only what is set and null for an empty form', () => {
    expect(profileBody(EMPTY_PROFILE)).toBeNull();
    expect(profileBody({ ...EMPTY_PROFILE, account: ' work-claude ', effort: 'high' })).toEqual({
      account: 'work-claude',
      effort: 'high',
      allow_fallback: false,
    });
    expect(profileBody({ ...EMPTY_PROFILE, allow_fallback: true })).toEqual({ allow_fallback: true });
    const p = { account: 'provider:codex', model: 'gpt-6-luna', allow_fallback: true };
    expect(profileBody(profileFormOf(p))).toEqual(p);
    expect(profileFormOf(null)).toEqual(EMPTY_PROFILE);
    expect(sameProfile(profileFormOf(p), { ...profileFormOf(p), model: ' gpt-6-luna ' })).toBe(true);
    expect(sameProfile(profileFormOf(p), EMPTY_PROFILE)).toBe(false);
  });

  it('knows the provider of an account choice and offers that provider’s efforts', () => {
    expect(profileProvider('provider:claude', accounts)).toBe('claude');
    expect(profileProvider('team-codex', accounts)).toBe('codex');
    expect(profileProvider('gone', accounts)).toBeNull();
    expect(profileProvider('', accounts)).toBeNull();
    expect(profileEfforts('claude')).not.toContain('ultra');
    expect(profileEfforts('codex')).toContain('ultra');
    // No provider: every effort some provider takes, none that no provider takes.
    expect(profileEfforts(null)).toEqual(expect.arrayContaining(['low', 'max', 'ultra', 'none']));
    expect(profileEfforts(null)).not.toContain('minimal');
  });

  it('drops a model of the other provider and an effort the new provider refuses on an account change', () => {
    const f = { ...EMPTY_PROFILE, model: 'gpt-6-luna', effort: 'ultra' as const };
    expect(withAccount(f, 'work-claude', accounts)).toEqual({ ...f, account: 'work-claude', model: '', effort: '' });
    expect(withAccount(f, 'provider:codex', accounts)).toEqual({ ...f, account: 'provider:codex' });
    // A model the catalog does not know stays (the master checks it).
    const typed = { ...EMPTY_PROFILE, model: 'my-model', effort: 'high' as const };
    expect(withAccount(typed, 'work-claude', accounts)).toEqual({ ...typed, account: 'work-claude' });
  });

  it('reads short on the badge and in full in its title', () => {
    const p = { account: 'provider:claude', model: 'claude-opus-5-5', effort: 'high' as const, allow_fallback: true };
    expect(profileText(p)).toBe('Claude · opus · high');
    expect(profileTitle(p)).toBe(
      'Run profile: account any Claude, model claude-opus-5-5, effort high, may fall back to another account',
    );
    expect(profileText({ account: 'team-codex', allow_fallback: false })).toBe('team-codex');
    expect(profileText({ allow_fallback: true })).toBe('fallback allowed');
  });
});

describe('RunProfileFields / RunProfileBadge (VM-1913)', () => {
  it('lists default, any-provider and the accounts by provider; effort and models follow the account', () => {
    const html = renderToString(
      <RunProfileFields
        value={{ ...EMPTY_PROFILE, account: 'work-claude', model: 'opus', effort: 'high' }}
        onChange={() => undefined}
        accounts={accounts}
      />,
    );
    expect(html).toContain('>Default</option>');
    expect(html).toContain('>Any Claude account</option>');
    expect(html).toContain('>Any Codex account</option>');
    expect(html).toContain('<optgroup label="Claude"');
    expect(html).toContain('>work-claude</option>');
    expect(html).toContain('>team-codex</option>');
    // Claude efforts only.
    expect(html).toContain('>xhigh</option>');
    expect(html).not.toContain('>ultra</option>');
    // The model picker holds the account's model with its catalog note.
    expect(html).toContain('aria-label="Model"');
    expect(html).toContain('Claude Opus 5.5');
    expect(html).toContain('Fall back to another account when this one is limited');
    expect(html).toMatch(/<button[^>]*>Clear<\/button>/);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Clear<\/button>/);
  });

  it('keeps an unknown account selectable and disables Clear when nothing is set', () => {
    const unknown = renderToString(
      <RunProfileFields value={{ ...EMPTY_PROFILE, account: 'old-acc' }} onChange={() => undefined} accounts={[]} />,
    );
    expect(unknown).toContain('>old-acc (unknown)</option>');
    const empty = renderToString(
      <RunProfileFields value={EMPTY_PROFILE} onChange={() => undefined} accounts={[]} scope="lane" />,
    );
    expect(empty).toMatch(/<button[^>]*disabled=""[^>]*>Clear<\/button>/);
    expect(empty).toContain('The lane&#x27;s tasks run with it');
  });

  it('shows the badge with its full text as the accessible name', () => {
    const html = renderToString(
      <RunProfileBadge profile={{ account: 'team-codex', effort: 'low', allow_fallback: false }} from="lane L2" />,
    );
    expect(html).toContain('team-codex · low');
    expect(html).toContain('aria-label="Run profile: account team-codex, effort low (from lane L2)"');
  });
});
