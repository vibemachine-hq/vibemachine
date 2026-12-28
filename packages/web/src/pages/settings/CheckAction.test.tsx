// The fix of a self-test result as a control (VM-2820): button, link, command line, busy, refused and failed.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DOCTOR_PAGES, type DoctorAction, type DoctorCheck, type Node } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ME_KEY } from '../../auth/AuthGate.js';
import { UiModeProvider } from '../../ui/simple.js';
import { actionControl, CheckActionView, masterDiskNode } from './CheckAction.js';
import { CheckList } from './DiagnosticsSettings.js';
import { NOT_ALLOWED } from '../../ui/notAllowed.js';

const uncordon: DoctorAction = {
  kind: 'uncordon',
  params: { node_id: 'N1' },
  text: 'Uncordon it when it should work again.',
  command: 'vibem node uncordon pi5',
};
const check = (over: Partial<DoctorCheck>): DoctorCheck => ({
  id: 'node.connection',
  title: 'Node connection',
  scope: 'node',
  node_id: 'N1',
  node_name: 'pi5',
  status: 'warn',
  detail: 'pi5 is cordoned',
  fix: 'Uncordon it: `vibem node uncordon pi5`.',
  ...over,
});

function render(el: React.ReactElement, { mode = 'expert' as 'expert' | 'simple', scope = 'owner' } = {}) {
  const c = new QueryClient();
  c.setQueryData(ME_KEY, { authenticated: true, scope });
  return renderToString(
    <QueryClientProvider client={c}>
      <UiModeProvider mode={mode}>
        <StaticRouter location="/settings/diagnostics">{el}</StaticRouter>
      </UiModeProvider>
    </QueryClientProvider>,
  );
}

describe('self-test fix buttons', () => {
  it('a check without an action keeps its fix text and gets no button', () => {
    const html = render(<CheckList checks={[check({})]} />);
    expect(html.replace(/<[^>]*>/g, '')).toContain('Fix: Uncordon it: vibem node uncordon pi5.');
    expect(html).not.toContain('data-testid="check-action"');
  });

  it('a check with one: the button in both modes, the command only in expert mode', () => {
    const list = <CheckList checks={[check({ action: uncordon })]} />;
    const expert = render(list);
    expect(expert).toMatch(/<button[^>]*>Uncordon</);
    expect(expert).toContain('aria-label="Copy vibem node uncordon pi5"');
    const simple = render(list, { mode: 'simple' });
    expect(simple).toMatch(/<button[^>]*>Uncordon</);
    expect(simple).toContain('Uncordon it when it should work again.');
    expect(simple.replace(/<[^>]*>/g, '')).not.toContain('vibem node');
  });

  it('who may not use it sees it disabled with the reason', () => {
    const html = render(<CheckList checks={[check({ action: uncordon })]} />, { scope: 'controller:P1' });
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Uncordon</);
    expect(html).toContain(`>${NOT_ALLOWED}<`);
  });

  it('busy, failed and answered', () => {
    const view = (over: object) => render(<CheckActionView action={uncordon} onAct={() => {}} {...over} />);
    expect(view({ busy: true })).toMatch(/<button[^>]*disabled=""[^>]*>Working…</);
    expect(view({ error: 'node not found' })).toContain('node not found');
    expect(view({ result: 'Login accepted on pi5' })).toContain('Login accepted on pi5');
  });

  it('pages and nodes are links; a login without a node goes to the matrix', () => {
    const to = (a: Pick<DoctorAction, 'kind' | 'params'>) =>
      actionControl({ text: null, command: null, ...a } as DoctorAction);
    for (const page of DOCTOR_PAGES)
      expect(to({ kind: 'open', params: { page, node_id: 'N1' } })).toMatchObject({ as: 'link' });
    expect(to({ kind: 'open', params: { page: 'node_tools', node_id: 'N1' } })).toMatchObject({
      to: '/nodes/N1/tools',
    });
    expect(to({ kind: 'remove_node', params: { node_id: 'N1' } })).toMatchObject({ to: '/nodes/N1?remove=1' });
    expect(to({ kind: 'login', params: { account_id: 'A1', node_id: null } })).toMatchObject({
      to: '/integrations/ai?view=logins',
    });
    expect(to({ kind: 'login', params: { account_id: 'A1', node_id: 'N1' } })).toMatchObject({ as: 'dialog' });
  });

  it("whose disk is cleaned up: the master's own node, else the only one, else the owner picks (VM-2822)", () => {
    const node = (id: string, role: 'master+node' | 'node') => ({ id, role }) as Node;
    expect(masterDiskNode([node('A', 'node'), node('B', 'master+node')])?.id).toBe('B');
    expect(masterDiskNode([node('A', 'node')])?.id).toBe('A');
    expect(masterDiskNode([node('A', 'node'), node('B', 'node')])).toBeNull();
    expect(masterDiskNode([])).toBeNull();
  });
});
