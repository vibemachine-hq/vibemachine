// Settings › Diagnostics and the node page's self-test card (task VM-123): every state renders.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { DoctorCheck, DoctorState } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { DiagnosticsSettings, DOCTOR_KEY, groupChecks, NodeChecksCard, sortedChecks } from './DiagnosticsSettings.js';

const check = (over: Partial<DoctorCheck>): DoctorCheck => ({
  id: 'disk',
  title: 'Disk space of the data dir',
  scope: 'master',
  node_id: null,
  node_name: null,
  status: 'ok',
  detail: '40 GB free',
  fix: null,
  ...over,
});

const report = (checks: DoctorCheck[]): DoctorState => ({
  running: false,
  report: {
    trigger: 'daily',
    vibem_version: '1.2.0',
    started_at: new Date().toISOString(),
    finished_at: new Date().toISOString(),
    status: checks.some((c) => c.status === 'fail') ? 'fail' : 'ok',
    counts: {
      ok: checks.filter((c) => c.status === 'ok').length,
      warn: checks.filter((c) => c.status === 'warn').length,
      fail: checks.filter((c) => c.status === 'fail').length,
    },
    checks,
  },
});

const CHECKS = [
  check({}),
  check({
    id: 'tls.ca',
    title: 'TLS certificate: ca',
    status: 'warn',
    detail: 'expires in 20 days',
    fix: 'Replace the CA',
  }),
  check({
    id: 'node.connection',
    title: 'Node connection',
    scope: 'node',
    node_id: 'N1',
    node_name: 'gpu-box',
    status: 'fail',
    detail: 'gpu-box is offline',
    fix: 'Check the node service: docker logs vibem-node',
  }),
  check({ id: 'node.clock', title: 'Node clock', scope: 'node', node_id: 'N1', node_name: 'gpu-box', detail: '0.2 s' }),
];

function render(el: React.ReactElement, state?: DoctorState, nodes?: object[]) {
  const c = new QueryClient();
  if (state) c.setQueryData(DOCTOR_KEY, state);
  if (nodes) c.setQueryData(['nodes', 'list'], nodes);
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location="/settings/diagnostics">{el}</StaticRouter>
    </QueryClientProvider>,
  );
}

describe('Diagnostics', () => {
  it('Diagnose with controller (VM-30): only failing checks offer it, on the settings page and the node card', () => {
    const html = render(<DiagnosticsSettings />, report(CHECKS));
    expect(html.match(/>Diagnose</g)).toHaveLength(1);
    expect(html).toContain('find the cause and propose a fix');
    const node = render(<NodeChecksCard nodeId="N1" />, report(CHECKS));
    expect(node.match(/>Diagnose</g)).toHaveLength(1);
    const healthy = render(<DiagnosticsSettings />, report([check({})]));
    expect(healthy).not.toContain('>Diagnose<');
  });

  it('no report yet: says so with Run now', () => {
    const html = render(<DiagnosticsSettings />, { report: null, running: false });
    expect(html).toContain('No self-test yet');
    expect(html).toContain('Run now');
    expect(html).toContain('vibem-master doctor');
  });

  it('a report: summary, Master first then each node (linked), failures first with their fix', () => {
    const html = render(<DiagnosticsSettings />, report(CHECKS));
    expect(html).toContain('failing');
    expect(html).toContain('1 failing · 1 warning · 2 ok');
    expect(html).toContain('daily run, version 1.2.0');
    expect(html.indexOf('>Master<')).toBeLessThan(html.indexOf('Node gpu-box'));
    expect(html).toContain('href="/nodes/N1"');
    expect(html).toContain('Check the node service: docker logs vibem-node');
    expect(html).toContain('Replace the CA');
    expect(html.indexOf('TLS certificate: ca')).toBeLessThan(html.indexOf('Disk space of the data dir'));
  });

  it('while a run is in progress the button says Running…', () => {
    const html = render(<DiagnosticsSettings />, { ...report(CHECKS), running: true });
    expect(html).toContain('Running…');
    expect(html).toMatch(/<button[^>]*disabled/);
  });

  it('loading state before the first answer', () => {
    expect(render(<DiagnosticsSettings />)).toContain('Loading…');
  });

  it("the node card shows only that node's checks, or says there are none", () => {
    const html = render(<NodeChecksCard nodeId="N1" />, report(CHECKS));
    expect(html).toContain('gpu-box is offline');
    expect(html).not.toContain('Disk space of the data dir');
    expect(html).toContain('href="/settings/diagnostics"');
    expect(render(<NodeChecksCard nodeId="N2" />, report(CHECKS))).toContain('no checks for this node');
    expect(render(<NodeChecksCard nodeId="N2" />, { report: null, running: false })).toContain('No self-test yet');
  });

  it("a full data disk links to the clean-up of the master's own node (VM-2822)", () => {
    const nodes = [
      { id: 'N1', name: 'gpu-box', role: 'node' },
      { id: 'N0', name: 'pi5', role: 'master+node' },
    ];
    const full = report([check({ status: 'warn', fix: 'Free space' })]);
    const html = render(<DiagnosticsSettings />, full, nodes);
    expect(html).toContain('href="/nodes/N0/resources?free=disk"');
    expect(html).toContain('Free disk space on pi5…');
    expect(render(<DiagnosticsSettings />, full, nodes.slice(0, 1))).not.toContain('free=disk');
    expect(render(<DiagnosticsSettings />, report([check({})]), nodes)).not.toContain('free=disk');
  });

  it('sorting and grouping', () => {
    expect(sortedChecks(CHECKS).map((c) => c.status)).toEqual(['fail', 'warn', 'ok', 'ok']);
    expect(groupChecks(CHECKS).map((g) => [g.title, g.checks.length])).toEqual([
      ['Master', 2],
      ['Node gpu-box', 2],
    ]);
  });
});
