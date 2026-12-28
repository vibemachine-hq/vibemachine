// Provisioning UI (task 512): probes + sessions on the Nodes page, the session page with plan, approvals and inventory.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Probe, ProbeInventory, ProvisionSessionDetail, ProvisionStep } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { NodesPage } from '../NodesPage.js';
import { agentPill, keptSteps, pendingDangerous, provisionTone, retryable, stepProgress } from './ProvisionPages.js';
import { NODES_KEYS } from '../nodeModel.js';
import { PROVISION_KEYS, hardwareLine } from './provisionModel.js';

const NOW = new Date().toISOString();

const inventory: ProbeInventory = {
  collected_at: NOW,
  hostname: 'gpu-box',
  arch: 'amd64',
  kernel: '6.1.0-18-amd64',
  os: { id: 'debian', id_like: [], name: 'Debian GNU/Linux', version: '12' },
  cpu: { count: 8, model: 'Ryzen 7' },
  memory_mb: 32768,
  swap_mb: 0,
  filesystems: [{ mount: '/', fs: 'ext4', size_gb: 900, free_gb: 800 }],
  block_devices: [],
  gpus: [{ vendor: 'NVIDIA', model: 'RTX 4070' }],
  nvidia_driver: null,
  kvm: true,
  desktop: false,
  ssh: true,
  runtimes: { docker: null, podman: null, nix: null },
  network: [{ name: 'eth0', addresses: ['10.0.1.50/24'] }],
  notes: [],
};

const step = (over: Partial<ProvisionStep>): ProvisionStep => ({
  id: 's1',
  title: 'Install Docker',
  why: 'Runs need a container runtime.',
  changes: 'docker.io package',
  danger: [],
  rollback: null,
  status: 'pending',
  approved_at: null,
  started_at: null,
  finished_at: null,
  note: null,
  commands: 0,
  ...over,
});

const session = (over: Partial<ProvisionSessionDetail> = {}): ProvisionSessionDetail => ({
  id: '01PROV',
  probe_id: '01PROBE',
  probe_name: 'gpu box',
  probe_connected: true,
  status: 'awaiting_approval',
  run_id: null,
  plan: {
    summary: 'Docker, the vibem user and the node service; NVIDIA driver.',
    steps: [
      step({}),
      step({ id: 's2', title: 'NVIDIA driver', danger: ['kernel'], changes: 'nvidia-driver package' }),
      step({ id: 's3', title: 'Open port 3100', danger: ['network'], rollback: 'ufw delete allow 3100/tcp' }),
    ],
    proposed_at: NOW,
    approved_at: null,
    approved_by: null,
  },
  rejection: null,
  node_id: null,
  node_name: null,
  inbox_id: null,
  report: null,
  error: null,
  smoke: null,
  recipe_runbook_id: null,
  probe_removed_at: null,
  created_by: 'owner',
  created_at: NOW,
  updated_at: NOW,
  ended_at: null,
  inventory,
  ...over,
});

const probe: Probe = {
  id: '01PROBE',
  name: 'gpu box',
  hostname: 'gpu-box',
  arch: 'amd64',
  os: 'Debian GNU/Linux 12',
  version: '0.4.0',
  status: 'connected',
  inventory,
  sessions: [],
  created_at: NOW,
  last_seen_at: NOW,
};

function render(location: string, fill: (c: QueryClient) => void) {
  const client = new QueryClient();
  fill(client);
  return renderToString(
    <QueryClientProvider client={client}>
      <StaticRouter location={location}>
        <Routes>
          <Route path="/nodes/*" element={<NodesPage />} />
        </Routes>
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('provisioning helpers', () => {
  it('tones, progress, pending dangerous steps and the hardware line', () => {
    expect(provisionTone('awaiting_approval')).toBe('yellow');
    expect(provisionTone('done')).toBe('green');
    expect(provisionTone('failed')).toBe('red');
    expect(provisionTone('executing')).toBe('blue');
    const steps = session().plan!.steps;
    expect(pendingDangerous(steps).map((s) => s.id)).toEqual(['s2', 's3']);
    expect(stepProgress([step({ status: 'done' }), step({ status: 'skipped' }), step({})])).toBe('2/3 steps');
    expect(hardwareLine(inventory)).toBe('Debian GNU/Linux 12 · amd64 · 8 CPUs · 32 GB RAM');
  });
});

describe('agent state pill (VM-185)', () => {
  const pill = (state: 'starting' | 'working' | 'waiting' | 'idle' | 'ended', status = 'inspecting') =>
    agentPill({
      status: status as 'inspecting',
      agent: { state, run_status: state === 'ended' ? 'failed' : 'running' } as never,
    });
  it('labels and tones; nothing for a closed session or without an agent', () => {
    expect(pill('working')).toMatchObject({ label: 'Agent working', tone: 'blue' });
    expect(pill('waiting')).toMatchObject({ label: 'Agent waiting', tone: 'yellow' });
    expect(pill('idle')).toMatchObject({ label: 'Agent idle', tone: 'gray' });
    expect(pill('starting')).toMatchObject({ label: 'Agent starting' });
    expect(pill('ended')).toMatchObject({
      label: 'Agent ended',
      tone: 'red',
      title: expect.stringContaining('failed'),
    });
    expect(pill('working', 'done')).toBeNull();
    expect(agentPill({ status: 'inspecting', agent: null })).toBeNull();
    expect(agentPill({ status: 'inspecting' })).toBeNull();
  });
});

describe('provisioning pages', () => {
  it('the Nodes page lists machines being added, even before any node joined', () => {
    const html = render('/nodes', (c) => {
      c.setQueryData(NODES_KEYS.list, []);
      c.setQueryData(PROVISION_KEYS.probes, [probe]);
      c.setQueryData(PROVISION_KEYS.sessions, [session()]);
    });
    expect(html).toContain('Machines being added');
    expect(html).toContain('gpu box');
    expect(html).toContain('awaiting approval');
    expect(html).toContain('0/3 steps');
    expect(html).toContain('href="/nodes/provisions/01PROV"');
    expect(html).toContain('vibem node provision');
  });

  it('a probe without a session offers to start provisioning', () => {
    const html = render('/nodes', (c) => {
      c.setQueryData(NODES_KEYS.list, []);
      c.setQueryData(PROVISION_KEYS.probes, [probe]);
      c.setQueryData(PROVISION_KEYS.sessions, []);
    });
    expect(html).toContain('Start provisioning');
  });

  it('a plan waiting for approval: approve/reject, steps with why/changes/rollback and danger badges, inventory', () => {
    const html = render('/nodes/provisions/01PROV', (c) => c.setQueryData(PROVISION_KEYS.detail('01PROV'), session()));
    expect(html).toMatch(/Provisioning (<!-- -->)?gpu box/);
    expect(html).toContain('Approve plan…');
    expect(html).toContain('Reject with a note…');
    expect(html).toContain('Runs need a container runtime.');
    expect(html).toContain('ufw delete allow 3100/tcp');
    expect(html).toContain('kernel / drivers');
    expect(html).toContain('network / SSH');
    expect(html).toContain('RTX 4070');
    expect(html).toContain('10.0.1.50/24');
    // Steps only get their own approval button once the plan is approved.
    expect(html).not.toContain('Approve this step…');
  });

  it('executing: a pending dangerous step has its own approval; errors offer to restart the agent', () => {
    const s = session({
      status: 'executing',
      error: 'the agent could not start: no node can run it',
      plan: {
        ...session().plan!,
        approved_at: NOW,
        approved_by: 'owner',
        steps: [
          step({ status: 'done', commands: 2, note: 'docker 26' }),
          step({ id: 's2', title: 'NVIDIA driver', danger: ['kernel'] }),
        ],
      },
    });
    const html = render('/nodes/provisions/01PROV', (c) => c.setQueryData(PROVISION_KEYS.detail('01PROV'), s));
    expect(html).toContain('Approve this step…');
    expect(html).toContain('approved by owner');
    expect(html).toContain('docker 26');
    expect(html).toContain('Start the agent');
    expect(html).not.toContain('Approve plan…');
  });

  it('a failed step offers Retry, a done one Reopen, while the plan runs; not once the session ended (VM-294)', () => {
    const plan = (status: 'executing' | 'done') =>
      session({
        status,
        plan: {
          ...session().plan!,
          approved_at: NOW,
          approved_by: 'owner',
          steps: [
            step({ status: 'done', note: 'container started' }),
            step({ id: 's2', title: 'Start the node service', status: 'failed', note: 'EACCES on /data' }),
            step({ id: 's3', title: 'Open port 3100', danger: ['network'], status: 'approved', approved_at: NOW }),
          ],
        },
      });
    const html = render('/nodes/provisions/01PROV', (c) =>
      c.setQueryData(PROVISION_KEYS.detail('01PROV'), plan('executing')),
    );
    expect(html).toContain('aria-label="Retry step s2"');
    expect(html).toContain('aria-label="Reopen step s1"');
    expect(html).not.toContain('step s3"');
    expect(html).toContain('The agent cannot run a failed step again without you.');
    const ended = render('/nodes/provisions/01PROV', (c) =>
      c.setQueryData(PROVISION_KEYS.detail('01PROV'), plan('done')),
    );
    expect(ended).not.toContain('Retry…');
    expect(ended).not.toContain('Reopen…');
    expect(retryable({ status: 'failed' })).toBe(true);
    expect(retryable({ status: 'running' })).toBe(false);
  });

  it('a revised plan shows the kept done steps dimmed and marked kept, and the new steps to approve (VM-228)', () => {
    const s = session({
      plan: {
        ...session().plan!,
        steps: [
          step({ status: 'done', note: 'docker 26' }),
          step({ id: 's2', title: 'Start the node service', status: 'skipped' }),
          step({ id: 's3', title: 'Fix /data ownership' }),
          step({ id: 's4', title: 'Open port 3100', danger: ['network'] }),
        ],
      },
    });
    const html = render('/nodes/provisions/01PROV', (c) => c.setQueryData(PROVISION_KEYS.detail('01PROV'), s));
    expect(html).toContain('Approve revised plan…');
    expect(html).toContain('revision proposed');
    expect(html).toMatch(/Revised plan: (<!-- -->)?s1, s2/);
    expect(html).toContain('Kept from the plan');
    expect(html).toContain('New steps to approve');
    expect(html.match(/data-kept="true"/g)).toHaveLength(2);
    expect(html.match(/>kept</g)).toHaveLength(2);
    // Kept steps come first, the new ones after the heading.
    const newAt = html.indexOf('New steps to approve');
    expect(html.indexOf('docker 26')).toBeLessThan(newAt);
    expect(html.indexOf('Fix /data ownership')).toBeGreaterThan(newAt);
    // No Retry/Reopen while the revision waits for approval.
    expect(html).not.toContain('Reopen…');
    // A first plan has nothing kept.
    const first = render('/nodes/provisions/01PROV', (c) => c.setQueryData(PROVISION_KEYS.detail('01PROV'), session()));
    expect(first).not.toContain('New steps to approve');
    expect(first).not.toContain('data-kept');
    expect(keptSteps('awaiting_approval', s.plan!.steps)).toEqual(new Set(['s1', 's2']));
    expect(keptSteps('executing', s.plan!.steps).size).toBe(0);
  });

  it('the owner can message the agent while the session is open; not once it ended or before it has an agent (VM-202)', () => {
    const box = 'aria-label="Message the provisioning agent"';
    let html = render('/nodes/provisions/01PROV', (c) =>
      c.setQueryData(PROVISION_KEYS.detail('01PROV'), session({ status: 'inspecting', plan: null, run_id: '01RUN' })),
    );
    expect(html).toContain(box);
    expect(html).toContain('Answer the agent or tell it what to do');
    expect(html).toContain('aria-label="Send to the agent"');
    html = render('/nodes/provisions/01PROV', (c) =>
      c.setQueryData(PROVISION_KEYS.detail('01PROV'), session({ run_id: '01RUN' })),
    );
    expect(html).toContain(box);
    html = render('/nodes/provisions/01PROV', (c) =>
      c.setQueryData(PROVISION_KEYS.detail('01PROV'), session({ status: 'done', run_id: '01RUN', ended_at: NOW })),
    );
    expect(html).not.toContain(box);
    html = render('/nodes/provisions/01PROV', (c) => c.setQueryData(PROVISION_KEYS.detail('01PROV'), session()));
    expect(html).not.toContain(box);
  });

  it('inspecting after a rejection shows the note; done shows the report and the node', () => {
    let html = render('/nodes/provisions/01PROV', (c) =>
      c.setQueryData(
        PROVISION_KEYS.detail('01PROV'),
        session({ status: 'inspecting', plan: null, rejection: 'no swap' }),
      ),
    );
    expect(html).toContain('revising the plan after your note');
    expect(html).toContain('no swap');
    html = render('/nodes/provisions/01PROV', (c) =>
      c.setQueryData(
        PROVISION_KEYS.detail('01PROV'),
        session({ status: 'done', report: 'gpu-box joined', node_id: '01NODE', node_name: 'gpu-box', ended_at: NOW }),
      ),
    );
    expect(html).toContain('gpu-box joined');
    expect(html).toContain('href="/nodes/01NODE"');
    expect(html).not.toContain('>Cancel<');
    expect(html).not.toContain('After the join');
  });

  it('after the join: smoke checks, the node recipe and the removed probe (task 511)', () => {
    const html = render('/nodes/provisions/01PROV', (c) =>
      c.setQueryData(
        PROVISION_KEYS.detail('01PROV'),
        session({
          status: 'done',
          node_id: '01NODE',
          node_name: 'gpu-box',
          ended_at: NOW,
          probe_connected: false,
          smoke: {
            status: 'failed',
            checks: [
              { name: 'node', ok: true, detail: 'gpu-box is ready (amd64, vibem 0.4.0)' },
              { name: 'gpu', ok: false, detail: 'nvidia-smi failed' },
            ],
            started_at: NOW,
            finished_at: NOW,
          },
          recipe_runbook_id: '01RUNBOOK',
          probe_removed_at: NOW,
        }),
      ),
    );
    expect(html).toContain('After the join');
    expect(html).toContain('smoke test failed');
    expect(html).toContain('nvidia-smi failed');
    // The page's own way first, the command after it (VM-2848).
    expect(html).toMatch(/start Add node, then ask the.*href="\/controller".*Or run.*vibem runbook run/s);
    expect(html).toContain('vibem runbook run 01RUNBOOK --input session=&lt;id&gt;');
    expect(html).toContain('probe removed');
    expect(html).not.toContain('probe offline');
  });
});

/** The query's last refetch failed: TanStack keeps `data` and sets the error. */
function failRefresh(c: QueryClient, key: readonly unknown[], error: Error = new Error('master away')) {
  c.getQueryCache().find({ queryKey: key })!.setState({ status: 'error', error });
}

describe('a failed background refresh (VM-2568)', () => {
  it('the session page and the machines card keep what they have', () => {
    const page = render('/nodes/provisions/01SESS', (c) => {
      c.setQueryData(PROVISION_KEYS.detail('01SESS'), session());
      failRefresh(c, PROVISION_KEYS.detail('01SESS'));
    });
    expect(page).toContain('Could not refresh this session: ');
    expect(page).toContain('NVIDIA driver');
    const card = render('/nodes', (c) => {
      c.setQueryData(NODES_KEYS.list, []);
      c.setQueryData(PROVISION_KEYS.probes, [probe]);
      failRefresh(c, PROVISION_KEYS.probes);
    });
    expect(card).toContain('Machines being added');
    expect(card).toContain('Could not refresh the machines being added: ');
  });
});
