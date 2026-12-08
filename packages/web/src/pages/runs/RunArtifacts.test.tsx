// Run · Artifacts tab (task 377): test report from a JUnit artifact, artifacts table, screenshot gallery with the
// "Compare with run" candidates of earlier runs.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Artifact, Project, Run } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import {
  artifactTextKey,
  compareRuns,
  projectScreenshotsKey,
  retentionLabel,
  RunArtifacts,
  runArtifactsKey,
  screenshotsOf,
} from './RunArtifacts.js';

const P = '01JPROJ0000000000000000001';
const RUN = '01JRUN0000000000000000RUN5';
const OLD = '01JRUN0000000000000000RUN2';
const NEWER = '01JRUN0000000000000000RUN9';
const project = { id: P, slug: 'shop', name: 'Shop' } as unknown as Project;
const run = { id: RUN, project_id: P, created_at: '2026-11-27T05:00:00.000Z' } as unknown as Run;
const at = '2026-11-27T05:10:00.000Z';
const day = 86_400_000;

let n = 0;
function art(over: Partial<Artifact>): Artifact {
  n += 1;
  return {
    id: `01JART00000000000000000${String(n).padStart(3, '0')}`,
    version: 1,
    project_id: P,
    run_id: RUN,
    task_ids: [],
    kind: 'other',
    name: `file-${n}`,
    mime: 'application/octet-stream',
    size: 1024,
    sha256: 'x',
    created_at: at,
    created_by: `run:${RUN}`,
    expires_at: new Date(Date.now() + 30 * day - 1000).toISOString(),
    ...over,
  };
}

const junit = art({ kind: 'test_report', name: 'junit.xml', mime: 'application/xml', size: 20_480 });
const shotA = art({ kind: 'screenshot', name: 'devices-1280.png', mime: 'image/png', size: 182_000 });
const shotB = art({ kind: 'screenshot', name: 'devices-390.png', mime: 'image/png' });
const svg = art({ kind: 'screenshot', name: 'chart.svg', mime: 'image/svg+xml' });
const log = art({
  kind: 'log',
  name: 'pytest.log',
  mime: 'text/plain',
  expires_at: new Date(Date.now() + 14 * day - 1000).toISOString(),
});
const items = [junit, shotA, shotB, svg, log];
const earlier = [
  shotA,
  art({
    kind: 'screenshot',
    name: 'devices-1280.png',
    mime: 'image/png',
    run_id: OLD,
    created_at: '2026-11-26T10:00:00.000Z',
  }),
  art({ kind: 'screenshot', name: 'devices-1280.png', mime: 'image/png', run_id: NEWER }),
];
const XML = `<testsuites><testsuite name="unit" time="108"><testcase name="a"/><testcase name="b"><skipped/></testcase></testsuite>
<testsuite name="hardware"><testcase name="test_eject" file="tests/hw.py" line="212"><failure message="size 0 (expected &gt; 0)">trace</failure></testcase></testsuite></testsuites>`;

function render(data: Record<string, unknown>[]) {
  const c = new QueryClient();
  for (const d of data) c.setQueryData(d.key as unknown[], d.value);
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location="/">
        <RunArtifacts run={run} project={project} />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('run artifacts tab (task 377)', () => {
  it('test report, artifacts table and gallery', () => {
    const html = render([
      { key: runArtifactsKey(RUN), value: items },
      { key: artifactTextKey(junit.id), value: XML },
      { key: projectScreenshotsKey(P), value: earlier },
    ]);
    // Test report: totals, suites, the failing test with its location.
    expect(html).toContain('junit.xml · 2 suites');
    expect(html).toMatch(/>1<\/b> passed/);
    expect(html).toMatch(/>1<\/b> failed/);
    expect(html).toContain('aria-label="1 passed, 1 failed, 1 skipped"');
    expect(html).toContain('1m 48s');
    expect(html).toContain('✕ test_eject');
    expect(html).toContain('size 0 (expected &gt; 0)');
    expect(html).toContain('tests/hw.py:212');
    // Table: every artifact with kind, size, retention and an open link to its content.
    expect(html).toContain('>Artifacts<');
    expect(html).toContain('pytest.log');
    expect(html).toContain('>test report<');
    expect(html).toContain('20.0 KB');
    expect(html).toContain('>30 d<');
    expect(html).toContain('>14 d<');
    expect(html).toContain(`href="/api/v1/artifacts/${junit.id}/content"`);
    // Gallery: PNGs only (the SVG stays in the table), first selected, earlier run offered for compare.
    expect(html).toContain('aria-label="Show devices-1280.png"');
    expect(html).not.toContain('aria-label="Show chart.svg"');
    expect(html).toContain('aria-pressed="true" aria-label="Show devices-390.png"');
    expect(html).toContain('Compare with run…');
    expect(html).toContain(`run ${OLD.slice(-8).toLowerCase()} · `);
    expect(html).not.toContain(`run ${NEWER.slice(-8).toLowerCase()} ·`);
  });

  it('a non-JUnit report and an empty run', () => {
    const html = render([
      { key: runArtifactsKey(RUN), value: [junit] },
      { key: artifactTextKey(junit.id), value: '<html>nope</html>' },
    ]);
    expect(html).toContain('junit.xml is not a JUnit XML report.');
    expect(render([{ key: runArtifactsKey(RUN), value: [] }])).toContain('No artifacts');
  });

  it('helpers', () => {
    expect(screenshotsOf(items).map((a) => a.name)).toEqual(['devices-390.png', 'devices-1280.png']);
    expect(compareRuns(earlier, run, ['devices-390.png', 'devices-1280.png']).map((c) => c.runId)).toEqual([OLD]);
    expect(retentionLabel(new Date(Date.now() - 1000).toISOString())).toBe('due');
    expect(retentionLabel('garbage')).toBe('—');
  });
});

describe('"Compare with run" offers only runs with a same-named screenshot (VM-1236)', () => {
  const OTHER = '01JRUN0000000000000000RUN3';
  const unrelated = [
    art({ kind: 'screenshot', name: 'library-390.png', mime: 'image/png', run_id: OTHER }),
    art({ kind: 'screenshot', name: 'library-1280.png', mime: 'image/png', run_id: OTHER }),
  ];

  it('a run whose screenshots share no name is left out', () => {
    const names = ['devices-390.png', 'devices-1280.png'];
    expect(compareRuns([...earlier, ...unrelated], run, names).map((c) => c.runId)).toEqual([OLD]);
    expect(compareRuns(unrelated, run, names)).toEqual([]);
    // One shared name is enough.
    expect(compareRuns(unrelated, run, ['library-1280.png', 'devices-390.png']).map((c) => c.runId)).toEqual([OTHER]);
  });

  it('no earlier run with a same-named screenshot: no select', () => {
    const html = render([
      { key: runArtifactsKey(RUN), value: items },
      { key: projectScreenshotsKey(P), value: unrelated },
    ]);
    expect(html).toContain('aria-label="Show devices-390.png"');
    expect(html).not.toContain('Compare with run…');
    expect(html).not.toContain('“Compare with run”');
    expect(html).not.toContain(`run ${OTHER.slice(-8).toLowerCase()} ·`);
  });
});
