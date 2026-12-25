/**
 * Test machines card in a project's Danger zone (task VM-664, SPEC §17.43): the owner-only `test_machines.enabled`
 * switch with its warning, the nodes that allow test machines (node setting `runtime.allow_test_machines`) and that
 * both switches must be on. Off → on asks for a confirmation; on → off is immediate. Controllers get 403 from the API.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { nodeSettingMeta, type ConfigDocument, type Node, type Project } from '@vibem/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { allowsTestMachines, Card, CardHeader, ErrorLine, Pill } from '../../ui/kit.js';
import { Button, Dialog, Toggle } from '../controls.js';

/** What a test machine is and what it may do (the SPEC wording, §17.43). */
export const TEST_MACHINES_WARNING =
  'Runs of this project may ask a node for a throwaway privileged test machine: a container with systemd as PID 1 ' +
  'and its own Docker, which the node creates and owns (memory capped, one per run, removed at run end). It sits on ' +
  'the node’s network like a real machine, outside any egress policy, so an agent can reach your LAN from it. Use it ' +
  'to check machine installs and joins (e.g. a fresh node joining); turn it on only for projects that need it.';

/** The node setting's own description (Node → Settings → Runtime), shown in the confirmation. */
export const NODE_TEST_MACHINES_TEXT = nodeSettingMeta('runtime.allow_test_machines')?.description ?? '';

/** The effective `test_machines.enabled` of a config document and whether this project sets it itself. */
export function testMachinesOf(doc: ConfigDocument | undefined): { on: boolean; own: boolean } {
  const effective = (doc?.effective as { test_machines?: { enabled?: boolean } } | undefined)?.test_machines;
  const data = (doc?.data ?? {}) as { test_machines?: Record<string, unknown> };
  const own = !!data.test_machines && Object.prototype.hasOwnProperty.call(data.test_machines, 'enabled');
  return { on: effective?.enabled === true, own };
}

/** Names of the nodes whose owner allowed test machines. */
export function testMachineNodes(nodes: readonly Node[]): string[] {
  return nodes.filter(allowsTestMachines).map((n) => n.name);
}

export function TestMachinesCard({ project, doc }: { project: Project; doc: ConfigDocument | undefined }) {
  const qc = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const nodes = useQuery({
    queryKey: ['nodes', 'list', 'test-machines'],
    queryFn: async () => (await api.ops.listNodes({ query: { limit: 100 } })).items as Node[],
  });
  const state = testMachinesOf(doc);
  const save = useMutation({
    mutationFn: (on: boolean) =>
      api.ops.patchProjectConfig(
        { params: { id: project.id }, body: { test_machines: { enabled: on ? true : null } } as never },
        { ifVersion: doc!.version },
      ),
    onSuccess: () => setConfirming(false),
    // Awaited: the control stays locked until the new version is loaded, else the next click sends the old one (VM-2599).
    onSettled: () => qc.invalidateQueries({ queryKey: ['config', 'project', project.id] }),
  });
  const allowing = nodes.data ? testMachineNodes(nodes.data) : null;
  const nodesLine =
    allowing === null ? (
      'Checking which nodes allow test machines…'
    ) : allowing.length ? (
      <>
        {'Nodes that allow test machines: '}
        <span className="font-mono text-tx2">{allowing.join(', ')}</span>
        {'. Runs can get one only there.'}
      </>
    ) : (
      <>
        <span className="text-red">No node allows test machines yet</span>
        {': turn on Allow test machines in a node’s '}
        <Link to="/nodes" className="text-blue hover:underline">
          Settings
        </Link>
        {' too.'}
      </>
    );
  const dialog = confirming ? (
    <Dialog
      title={`Test machines for ${project.name}?`}
      onClose={() => {
        save.reset();
        setConfirming(false);
      }}
      actions={
        <>
          <Button onClick={() => setConfirming(false)}>Cancel</Button>
          <Button kind="danger" disabled={save.isPending} onClick={() => save.mutate(true)}>
            Turn on
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2">
        <p className="text-red">{TEST_MACHINES_WARNING}</p>
        <p>{`On the node (Allow test machines): ${NODE_TEST_MACHINES_TEXT}`}</p>
        <p data-testid="test-machine-nodes-confirm">{nodesLine}</p>
        {save.error ? <ErrorLine>{errorMessage(save.error)}</ErrorLine> : null}
      </div>
    </Dialog>
  ) : null;
  // Off: one line (VM-1740); the warning and the node list come with turning it on (the dialog says them).
  if (!state.on) {
    return (
      <Card>
        <div className="flex min-w-0 items-center gap-3 px-4 py-3" data-testid="test-machines-off">
          <span className="min-w-0 flex-1 text-[13px]">
            <span className="font-semibold">Test machines</span>
            <span className="text-tx3"> — off</span>
          </span>
          <Button label="Turn on test machines" disabled={!doc} onClick={() => setConfirming(true)}>
            Turn on
          </Button>
        </div>
        {dialog}
      </Card>
    );
  }
  return (
    <Card className="border-red bg-[color-mix(in_srgb,var(--red)_4%,var(--s1))]">
      <CardHeader
        title="Test machines"
        right={
          state.on ? (
            <Pill tone="red" mono>
              test machines
            </Pill>
          ) : undefined
        }
      />
      <p className="px-4 pt-3 text-[13px] text-red">{TEST_MACHINES_WARNING}</p>
      <div className="flex items-center gap-3 px-4 py-3">
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="text-[13px] font-semibold">Let this project’s runs use test machines</span>
          <span className="font-mono text-[11px] text-tx3">test_machines.enabled</span>
          <span className="text-[12px] text-tx3">
            Both switches must be on: this one and Allow test machines on the node the run asks (Node → Settings →
            Runtime & isolation). While either is off, a run’s request is refused.
          </span>
          {state.on && !state.own ? (
            <span className="text-[12px] text-red">On for all projects in the global settings.</span>
          ) : null}
        </span>
        <Toggle
          danger
          on={state.on}
          label="Test machines"
          disabled={!doc || (state.on && !state.own)}
          saving={save.isPending}
          onChange={(on) => (on ? setConfirming(true) : save.mutate(false))}
        />
      </div>
      <div className="border-t border-bd px-4 py-3 text-[12px] break-words text-tx3" data-testid="test-machine-nodes">
        {nodesLine}
        {' Only you can change this; a controller’s change is refused.'}
      </div>
      {save.error && !confirming ? (
        <ErrorLine className="px-4 pb-3 text-[12px]">{errorMessage(save.error)}</ErrorLine>
      ) : null}
      {dialog}
    </Card>
  );
}
