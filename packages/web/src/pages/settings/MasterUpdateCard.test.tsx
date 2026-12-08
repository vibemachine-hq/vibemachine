// Settings › Updates & backups › VibeMachine updates (task VM-1334): an available release with its notes and Update
// now, up to date, a failed check, no self-update pipeline (the reason), a running update with its run link.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { MasterUpdateStatus } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { checkText, MASTER_UPDATE_KEY, MasterUpdateCard, runningText } from './MasterUpdateCard.js';

const RUN = '01M9B5000000000000000000RN';
const hourAgo = new Date(Date.now() - 3_600_000).toISOString();

const status = (over: Partial<MasterUpdateStatus> = {}): MasterUpdateStatus => ({
  check: true,
  channel: 'stable',
  interval_hours: 6,
  auto_apply: false,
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
  checked_at: hourAgo,
  next_check_at: hourAgo,
  error: null,
  apply: {
    configured: true,
    pipeline: 'self-update',
    pipeline_id: '01M9B5000000000000000000PL',
    reason: null,
    install: { method: 'install.sh', dir: '/opt/vibemachine' },
    run: null,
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
  it('an available release: its tag, notes, release page and Update now', () => {
    const html = render(status());
    expect(html).toContain('v0.5.0<!-- --> available');
    expect(html).toContain('One-click update of the master');
    expect(html).toContain('日本語のリリースノート');
    expect(html).toContain('href="https://github.com/vibemachine-hq/vibemachine/releases/tag/v0.5.0"');
    expect(html).toContain('Update now');
    expect(html).toContain('Check now');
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

  it('up to date: no Update now', () => {
    const html = render(status({ available: false, current: { ...status().current, version: '0.5.0' } }));
    expect(html).toContain('Up to date: v0.5.0 is the newest on the stable channel.');
    expect(html).not.toContain('Update now<');
  });

  it('a failed check keeps the earlier find and says why', () => {
    const html = render(status({ error: 'ghcr.io answered 503 for the tags of vibemachine-hq/vibemachine' }));
    expect(html).toContain('The last check failed: <!-- -->ghcr.io answered 503');
    expect(html).toContain('showing what the check before found');
  });

  it('without a self-update pipeline: the reason and the install, no Update now button', () => {
    const html = render(
      status({
        apply: {
          ...status().apply,
          configured: false,
          pipeline_id: null,
          reason: 'no global pipeline "self-update"',
        },
      }),
    );
    expect(html).toContain('Update now unavailable');
    expect(html).toContain('no global pipeline &quot;self-update&quot;');
    expect(html).toContain('installed with install.sh in /opt/vibemachine');
    expect(html).not.toContain('>Update now</button>');
  });

  it('a running update links its run and disables Update now; one waiting for approval says so', () => {
    const run = {
      id: RUN,
      status: 'running' as const,
      tag: 'v0.5.0',
      created_at: hourAgo,
      ended_at: null,
      error: null,
    };
    const html = render(status({ apply: { ...status().apply, run } }));
    expect(html).toContain(`href="/pipelines/self-update/runs/${RUN}"`);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Update now<\/button>/);
    expect(html).toContain('Update to v0.5.0 running, started');
    const waiting = render(status({ apply: { ...status().apply, run: { ...run, status: 'waiting_approval' } } }));
    expect(waiting).toContain('waits for your approval in the inbox');
  });

  it('texts', () => {
    expect(runningText(status())).toBe('0.4.0 (a1a1a1a1), image tag v0.4.0');
    expect(checkText({ check: false, checked_at: null, interval_hours: 6 })).toBe(
      'Not checked yet; scheduled checks are off',
    );
    expect(render()).toContain('Loading…');
  });
});
