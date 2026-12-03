// Danger mode A4 (task VM-474): the "Host admin" prompt block of the danger session.
import { ConfigSchema, DEFAULT_CONFIG } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { COMPANION_HOST_RULES, hostAdminBlock, hostRulesPath } from './host-admin.js';

const controllers = (over: Partial<(typeof DEFAULT_CONFIG)['controllers']> = {}) => ({
  ...DEFAULT_CONFIG.controllers,
  ...over,
});

describe('Host admin block (VM-474)', () => {
  it('config keys: no rules file and ~/CHANGELOG.md by default; both are validated', () => {
    expect(DEFAULT_CONFIG.controllers.danger_host_rules).toBeNull();
    expect(DEFAULT_CONFIG.controllers.danger_changelog_path).toBe('~/CHANGELOG.md');
    const parse = (c: object) =>
      ConfigSchema.safeParse({ ...DEFAULT_CONFIG, controllers: { ...DEFAULT_CONFIG.controllers, ...c } }).success;
    expect(parse({ danger_host_rules: '/srv/HOST-RULES.md', danger_changelog_path: '/root/CHANGES.md' })).toBe(true);
    expect(parse({ danger_host_rules: '' })).toBe(false);
    expect(parse({ danger_changelog_path: '' })).toBe(false);
    expect(parse({ danger_changelog_path: null })).toBe(false);
  });

  it('host rules: the configured file wins, else the companion HOST-RULES.md, else none', () => {
    expect(hostRulesPath({ controllers: controllers({ danger_host_rules: '/srv/rules.md' }), companion: true })).toBe(
      '/srv/rules.md',
    );
    expect(hostRulesPath({ controllers: controllers(), companion: true })).toBe(COMPANION_HOST_RULES);
    expect(COMPANION_HOST_RULES).toBe('danger/companion/HOST-RULES.md');
    expect(hostRulesPath({ controllers: controllers(), companion: false })).toBeNull();
  });

  it('every rule: rules file, /etc backups, change log, ask first, disk and temperature, no secrets', () => {
    const text = hostAdminBlock({ controllers: controllers(), companion: true, node: null });
    expect(text.startsWith('## Host admin (danger mode)')).toBe(true);
    expect(text).toContain("the master's host");
    expect(text).toContain('the host rules: `danger/companion/HOST-RULES.md`');
    expect(text).toContain('copy it to `<file>.bak-<YYYY-MM-DD>`');
    expect(text).toContain('to `~/CHANGELOG.md`');
    expect(text).toMatch(/Ask first.*wait for the owner's yes/s);
    expect(text).toMatch(/deleting\s+data, volumes/);
    expect(text).toMatch(/network, SSH or firewall/);
    expect(text).toContain('bootloader');
    expect(text).toContain('`df -h /` and the temperature');
    expect(text).toContain('Never print secrets');
    // Prompt text stays within 120 columns.
    for (const line of text.split('\n')) expect(line.length, line).toBeLessThanOrEqual(120);
  });

  it('a configured rules file and change log, a chosen node; without any rules file it asks the owner', () => {
    const own = hostAdminBlock({
      controllers: controllers({ danger_host_rules: '/srv/HOST-RULES.md', danger_changelog_path: '/root/CHANGES.md' }),
      companion: false,
      node: 'pi5',
    });
    expect(own).toContain('the host of node `pi5`');
    expect(own).toContain('the host rules: `/srv/HOST-RULES.md`');
    expect(own).toContain('to `/root/CHANGES.md`');
    const none = hostAdminBlock({ controllers: controllers(), companion: false, node: null });
    expect(none).toContain('no host rules file is configured');
    expect(none).not.toContain('HOST-RULES.md');
    for (const line of none.split('\n')) expect(line.length, line).toBeLessThanOrEqual(120);
  });
});
