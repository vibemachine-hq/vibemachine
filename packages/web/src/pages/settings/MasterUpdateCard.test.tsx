// Settings › Updates & backups › VibeMachine updates (task VM-1334): an available release with its notes and the
// command that installs it (VM-1582), up to date, a failed check, no known command.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { MasterUpdateStatus } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { checkText, MasterUpdateCard, runningText } from './MasterUpdateCard.js';
import { MASTER_UPDATE_KEY } from './SkipMasterRelease.js';

const hourAgo = new Date(Date.now() - 3_600_000).toISOString();

const status = (over: Partial<MasterUpdateStatus> = {}): MasterUpdateStatus => ({
  check: true,
  channel: 'stable',
  interval_hours: 6,
  current: {
    version: '0.4.0',
    commit: 'a1'.repeat(20),
    image: 'ghcr.io/vibemachine-hq/vibemachine:v0.4.0',
    tag: 'v0.4.0',
  },
  latest: {
    version: '0.5.0',
    tag: 'v0.5.0',
    channel: 'stable',
    kind: 'release',
    nightly: null,
    commit: null,
    published_at: hourAgo,
    notes: "## What's new\n- One-click update of the master\n- 日本語のリリースノート",
    url: 'https://github.com/vibemachine-hq/vibemachine/releases/tag/v0.5.0',
  },
  available: true,
  skipped_version: null,
  skipped: false,
  checked_at: hourAgo,
  next_check_at: hourAgo,
  error: null,
  how: {
    install: { method: 'install.sh', dir: '/srv/vibem' },
    command:
      'curl -fsSL https://github.com/vibemachine-hq/vibemachine/releases/latest/download/install.sh | sudo sh -s -- --update --version v0.5.0 --dir /srv/vibem',
    source: 'install.sh',
  },
  ...over,
});

function render(data?: MasterUpdateStatus) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (data) qc.setQueryData(MASTER_UPDATE_KEY, data);
  return renderToString(
    <QueryClientProvider client={qc}>
      <StaticRouter location="/settings?section=updates">
        <MasterUpdateCard />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('VibeMachine updates card (VM-1334)', () => {
  it('an available release: its tag, notes, release page and the command that installs it (VM-1582)', () => {
    const html = render(status());
    expect(html).toContain('v0.5.0<!-- --> available');
    expect(html).toContain('One-click update of the master');
    expect(html).toContain('日本語のリリースノート');
    expect(html).toContain('href="https://github.com/vibemachine-hq/vibemachine/releases/tag/v0.5.0"');
    expect(html).toContain('Install it on the host with the install script (installed in /srv/vibem):');
    expect(html).toContain('--update --version v0.5.0 --dir /srv/vibem');
    expect(html).toContain('aria-label="Copy Update command"');
    expect(html).not.toContain('Update now');
    expect(html).toContain('Check now');
    expect(html).toContain('aria-label="Skip VibeMachine v0.5.0"');
    expect(html).not.toContain('Undo skip');
    expect(html).not.toMatch(/undefined|NaN/);
  });

  it('a nightly on the pre-release channel: its version, date and the changes link (VM-1360)', () => {
    const html = render(
      status({
        channel: 'prerelease',
        latest: {
          ...status().latest!,
          version: '0.5.1-nightly.20261209',
          tag: '0.5.1-nightly.20261209',
          channel: 'prerelease',
          kind: 'nightly',
          nightly: '2026-12-09',
          notes: '- fix(web): a fix (bbbbbbbb)',
          url: 'https://github.com/vibemachine-hq/vibemachine/compare/a...b',
        },
      }),
    );
    expect(html).toContain('nightly 0.5.1-nightly.20261209<!-- --> available');
    expect(html).toContain('nightly of <!-- -->2026-12-09');
    expect(html).toContain('Changes on GitHub');
    expect(html).toContain('pre-release');
    expect(html).not.toMatch(/undefined|NaN/);
  });

  it('a skipped release (VM-2125): calm, no notes, its command and Undo skip', () => {
    const html = render(status({ skipped: true, skipped_version: '0.5.0' }));
    expect(html).toContain('data-testid="master-update-skipped"');
    expect(html).toContain('v0.5.0<!-- --> available (skipped)');
    expect(html).toContain('Undo skip');
    expect(html).toContain('--update --version v0.5.0 --dir /srv/vibem');
    expect(html).not.toContain('One-click update of the master');
    expect(html).not.toContain('data-testid="master-update-available"');
    expect(html).not.toContain('Skip VibeMachine');
    expect(html).not.toMatch(/undefined|NaN/);
    // A newer release than the skipped one: the notice is back with its Skip button.
    const newer = render(status({ skipped: false, skipped_version: '0.4.5' }));
    expect(newer).toContain('data-testid="master-update-available"');
    expect(newer).toContain('aria-label="Skip VibeMachine v0.5.0"');
  });

  it('up to date: no command', () => {
    const html = render(status({ available: false, current: { ...status().current, version: '0.5.0' } }));
    expect(html).toContain('Up to date: v0.5.0 is the newest on the stable channel.');
    expect(html).not.toContain('data-testid="master-update-how"');
  });

  it('a failed check keeps the earlier find and says why', () => {
    const html = render(status({ error: 'ghcr.io answered 503 for the tags of vibemachine-hq/vibemachine' }));
    expect(html).toContain('The last check failed: <!-- -->ghcr.io answered 503');
    expect(html).toContain('showing what the check before found');
  });

  it('a failed check with nothing found before shows the failure only, not "no release found" (VM-1831)', () => {
    const html = render(
      status({ error: 'no release source on this master', latest: null, available: false, checked_at: hourAgo }),
    );
    expect(html).toContain('The last check failed: <!-- -->no release source on this master');
    expect(html).toContain('Last check failed 1 h ago, every 6 h');
    expect(html).not.toContain('No release found');
    expect(html).not.toContain('Checked 1 h ago');
    expect(html).not.toContain('showing what the check before found');
    expect(html).not.toContain('data-testid="master-update-current"');
    // A check that went through and found nothing still says so.
    const none = render(status({ latest: null, available: false }));
    expect(none).toContain('No release found on the stable channel.');
    expect(none).toContain('Checked 1 h ago, every 6 h');
  });

  it('a configured command (updates.command); without one: where to look', () => {
    const cfg = render(status({ how: { install: null, command: 'deploy.sh --tag v0.5.0', source: 'config' } }));
    expect(cfg).toContain('Install it on the host with:');
    expect(cfg).toContain('value="deploy.sh --tag v0.5.0"');
    const none = render(status({ how: { install: null, command: null, source: 'none' } }));
    expect(none).toContain('Install it the way this master was deployed');
    expect(none).toContain('updates.command');
    expect(none).not.toMatch(/undefined|NaN/);
  });

  it('texts', () => {
    expect(runningText(status())).toBe('0.4.0 (a1a1a1a1), image tag v0.4.0');
    expect(checkText({ check: false, checked_at: null, interval_hours: 6 })).toBe(
      'Not checked yet; scheduled checks are off',
    );
    expect(render()).toContain('Loading…');
  });
});
