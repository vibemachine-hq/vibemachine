// Reset of a diverged mirror (VM-2831): when it is offered, to whom, and what the question names.
import type { Project, Repo } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { renderBothModes, renderInMode } from '../../ui/renderModes.js';
import { MirrorsSection, ResetMirrorDialog, pushMirrorText } from './Mirrors.js';
import { mirrorStatus, type MirrorDivergence } from './model.js';

const project = { id: 'P1', slug: 'shop' } as Project;
const mirror = { name: 'gh', url: 'https://github.example.com/me/shop.git', credential: null, auto: true };
const repo = {
  id: 'R0',
  name: 'workspace',
  merge_to: 'main',
  default_branch: 'main',
  mirrors: [mirror],
} as unknown as Repo;
const lost = { sha: 'd'.repeat(40), author: 'Someone', date: '2026-12-20T10:00:00Z', subject: 'Hotfix on the mirror' };
const found = { sha: 'a'.repeat(40), mirror_sha: 'b'.repeat(40), dropped: [lost], dropped_count: 1 };
let n = 0;
const job = (status: string, result: object | null, params: object = {}) => ({
  id: `J${++n}`,
  status,
  params: { repo_id: 'R0', mirror: 'gh', branch: 'main', ...params },
  result: result as Record<string, unknown> | null,
  created_at: '2026-12-21T10:00:00Z',
});
const diverged = (params: object = {}, over: object = {}) =>
  job('failed', { status: 'diverged', ...found, ...over }, params);
const pushed = (params: object = {}) => job('succeeded', { status: 'pushed', sha: 'c'.repeat(40) }, params);
const branches = (jobs: ReturnType<typeof job>[]) => mirrorStatus(jobs, 'R0', 'gh').diverged.map((d) => d.branch);

describe('which mirror branches have diverged (jobs newest first)', () => {
  it('the newest push of each branch that got that far decides', () => {
    expect(branches([diverged()])).toEqual(['main']);
    expect(branches([pushed(), diverged()])).toEqual([]);
    expect(branches([job('running', null), diverged()])).toEqual([]);
    // Another branch, a failed connection or a reset the scan blocked do not settle it.
    expect(branches([pushed({ branch: 'dev' }), diverged()])).toEqual(['main']);
    expect(branches([job('failed', null), diverged()])).toEqual(['main']);
    expect(branches([job('failed', { status: 'blocked' }, { reset_from: 'b'.repeat(40) }), diverged()])).toEqual([
      'main',
    ]);
    expect(branches([job('failed', { status: 'blocked' }), diverged()])).toEqual([]);
  });

  it('a reset stopped by a newer push shows the new head', () => {
    const jobs = [
      diverged({ reset_from: found.mirror_sha }, { mirror_sha: 'e'.repeat(40), dropped_count: 2 }),
      diverged(),
    ];
    expect(mirrorStatus(jobs, 'R0', 'gh').diverged).toMatchObject([{ mirror_sha: 'e'.repeat(40), dropped_count: 2 }]);
  });
});

describe('Push now', () => {
  it('promises no force only for an ordinary mirror; a one-way mirror is overwritten (VM-2689)', () => {
    expect(pushMirrorText(mirror, 'main')).toMatch(/pushes main to https:\S+ without force\.$/);
    const oneWay = pushMirrorText({ ...mirror, force: true }, 'main');
    expect(oneWay).toContain("commits that exist only on the mirror's main are overwritten");
    expect(oneWay).not.toContain('without force');
  });
});

describe('Reset the mirror…', () => {
  const section = (owner: boolean, jobs: unknown[]) =>
    renderBothModes(<MirrorsSection repo={repo} project={project} owner={owner} />, {
      seed: (c) => c.setQueryData(['mirror-jobs', 'P1', 'R0', 'gh'], jobs),
    });
  it('only on a diverged mirror, in expert mode', () => {
    expect(section(true, []).expert).not.toContain('Reset the mirror');
    const { simple, expert } = section(true, [diverged()]);
    expect(expert).toContain('main has diverged: 1 commit only on the mirror.');
    expect(expert).toContain('Reset the mirror…');
    expect(simple).not.toContain('Reset the mirror');
  });
  it('without the right: the reason instead of the button', () => {
    const { expert } = section(false, [diverged()]);
    expect(expert).toContain('Only the owner resets a mirror.');
    expect(expert).not.toContain('Reset the mirror…');
  });

  const ask = (over: Partial<MirrorDivergence> = {}, error?: unknown) =>
    renderInMode(
      <ResetMirrorDialog
        project={project}
        repo={repo}
        mirror={mirror}
        diverged={{ branch: 'main', job_id: 'J1', ...found, ...over }}
        onClose={() => undefined}
        initialError={error}
      />,
      'expert',
    );
  it('the question shows both heads and names what is lost', () => {
    const html = ask({ dropped_count: 60 });
    for (const s of [
      'b'.repeat(12),
      'a'.repeat(12),
      'Hotfix on the mirror',
      'Someone',
      '2026-12-20',
      '… and 59 commits more.',
      'Reset and lose 60 commits',
    ])
      expect(html).toContain(s);
  });
  it('a refused request stays in the question', () => {
    expect(ask({}, new Error('the master said no'))).toMatch(/the master said no/i);
  });
});
