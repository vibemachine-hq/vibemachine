/**
 * Full machine access card in a project's Danger zone (decision 67, task VM-36): the owner-only `full_access` switch
 * with its warning, what it means per runtime, and the nodes that allow it (node setting `runtime.allow_full_access`).
 * Off → on asks for a confirmation; on → off is immediate. Controllers get 403 from the API.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FULL_ACCESS_NOTE, type ConfigDocument, type Node, type Project } from '@vibem/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { allowsFullAccess, Card, CardHeader, ErrorLine, FullAccessPill } from '../../ui/kit.js';
import { Button, Dialog, Toggle } from '../controls.js';

export const FULL_ACCESS_WARNING =
  'Every run of this project gets the whole machine: an agent that is prompt-injected or wrong can install anything, ' +
  'change or break the node’s system, start services and read whatever the node can read. Turn it on only for ' +
  'projects that need system access, on machines you can give away.';

/** The effective `full_access` of a config document and whether this project sets it itself. */
export function fullAccessOf(doc: ConfigDocument | undefined): { on: boolean; own: boolean } {
  const on = (doc?.effective as { full_access?: boolean } | undefined)?.full_access === true;
  const own = Object.prototype.hasOwnProperty.call(doc?.data ?? {}, 'full_access');
  return { on, own };
}

/** Names of the nodes whose owner allowed full machine access. */
export function allowingNodes(nodes: readonly Node[]): string[] {
  return nodes.filter(allowsFullAccess).map((n) => n.name);
}

export function FullAccessCard({ project, doc }: { project: Project; doc: ConfigDocument | undefined }) {
  const qc = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const nodes = useQuery({
    queryKey: ['nodes', 'list', 'full-access'],
    queryFn: async () => (await api.ops.listNodes({ query: { limit: 100 } })).items as Node[],
  });
  const state = fullAccessOf(doc);
  const save = useMutation({
    mutationFn: (on: boolean) =>
      api.ops.patchProjectConfig(
        { params: { id: project.id }, body: { full_access: on ? true : null } as never },
        { ifVersion: doc!.version },
      ),
    onSuccess: () => setConfirming(false),
    // Awaited: the control stays locked until the new version is loaded, else the next click sends the old one (VM-2599).
    onSettled: () => {
      // The settings document and the project header's effective config (both under this key).
      return qc.invalidateQueries({ queryKey: ['config', 'project', project.id] });
    },
  });
  const allowing = nodes.data ? allowingNodes(nodes.data) : null;
  return (
    <Card className="border-red bg-[color-mix(in_srgb,var(--red)_4%,var(--s1))]">
      <CardHeader title="Full machine access" right={state.on ? <FullAccessPill what="project" /> : undefined} />
      <p className="px-4 pt-3 text-[13px] text-red">{FULL_ACCESS_WARNING}</p>
      <div className="flex items-center gap-3 px-4 py-3">
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="text-[13px] font-semibold">Give this project’s runs sudo / root</span>
          <span className="font-mono text-[11px] text-tx3">full_access</span>
          <span className="text-[12px] text-tx3">{`Host runtime: ${FULL_ACCESS_NOTE.host}`}</span>
          <span className="text-[12px] text-tx3">{`Docker runtime: ${FULL_ACCESS_NOTE.docker}`}</span>
          <span className="text-[12px] text-tx3">
            Network full and every action allowed in the prompt, whatever the other settings say.
          </span>
          {state.on && !state.own ? (
            <span className="text-[12px] text-red">On for all projects in the global settings.</span>
          ) : null}
        </span>
        <Toggle
          danger
          on={state.on}
          label="Full machine access"
          disabled={!doc || (state.on && !state.own)}
          saving={save.isPending}
          onChange={(on) => (on ? setConfirming(true) : save.mutate(false))}
        />
      </div>
      <div className="border-t border-bd px-4 py-3 text-[12px] break-words text-tx3">
        {allowing === null ? (
          'Checking which nodes allow it…'
        ) : allowing.length ? (
          <>
            {'Nodes that allow it: '}
            <span className="font-mono text-tx2">{allowing.join(', ')}</span>
            {'. Runs go only there.'}
          </>
        ) : (
          <>
            <span className="text-red">No node allows it yet</span>
            {': runs of this project are refused until you turn on Allow full machine access in a node’s '}
            <Link to="/nodes" className="text-blue hover:underline">
              Settings
            </Link>
            .
          </>
        )}
        {' Only you can change this; every change and every such run is audited.'}
      </div>
      {save.error && !confirming ? (
        <ErrorLine className="px-4 pb-3 text-[12px]">{errorMessage(save.error)}</ErrorLine>
      ) : null}
      {confirming ? (
        <Dialog
          title={`Full machine access for ${project.name}?`}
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
            <p className="text-red">{FULL_ACCESS_WARNING}</p>
            <p>{FULL_ACCESS_NOTE.docker}</p>
            {save.error ? <ErrorLine>{errorMessage(save.error)}</ErrorLine> : null}
          </div>
        </Dialog>
      ) : null}
    </Card>
  );
}
