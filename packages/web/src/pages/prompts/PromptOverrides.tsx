/**
 * Prompt overrides of a project (task VM-563, Project › Settings › Prompts): every prompt the project has its own
 * version of — builder modes and the rest (`controller`, `merge-rules`, …), which the builder above never shows.
 * Each row: name, version, last change; "Reset to global" when a global prompt of that name exists (the project
 * follows it again), else "Delete" (the project then runs without it). Both confirmed, `DELETE /projects/:id/prompts/:name`.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ruleModeOf, type Project, type Prompt } from '@vibem/shared';
import { useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { ago } from '../../ui/format.js';
import { Card, CardHeader, ErrorLine, Note, Pill } from '../../ui/kit.js';
import { Button, Dialog } from '../controls.js';
import { BUILDER_MODES } from './model.js';

export interface PromptOverride {
  name: string;
  version: number;
  updated_at: string;
  agent_editable: boolean;
  /** A global prompt of this name exists: deleting the override resets the project to it. */
  hasGlobal: boolean;
  /** One of the builder modes (dev/test/merge/research/design). */
  builderMode: boolean;
}

/** The project's own prompts (scope `project`) by name, each with whether a global prompt of that name exists. */
export function overridesOf(project: readonly Prompt[], global: readonly Prompt[] | undefined): PromptOverride[] {
  const globals = new Set((global ?? []).map((p) => p.name));
  return (
    project
      // Rules (VM-1735) have their own section.
      .filter((p) => p.scope === 'project' && ruleModeOf(p.name) === undefined)
      .map((p) => ({
        name: p.name,
        version: p.version,
        updated_at: p.updated_at,
        agent_editable: p.agent_editable,
        hasGlobal: globals.has(p.name),
        builderMode: (BUILDER_MODES as readonly string[]).includes(p.name),
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
  );
}

export const promptsKey = (projectId: string) => ['prompts', 'project', projectId] as const;
export const GLOBAL_PROMPTS_KEY = ['prompts', 'global'] as const;

export function PromptOverrides({ project }: { project: Project }) {
  const qc = useQueryClient();
  const own = useQuery({
    queryKey: promptsKey(project.id),
    queryFn: async () =>
      (await api.ops.listProjectPrompts({ params: { id: project.id }, query: { limit: 500 } as never }))
        .items as Prompt[],
  });
  const global = useQuery({
    queryKey: GLOBAL_PROMPTS_KEY,
    queryFn: async () => (await api.ops.listGlobalPrompts({ query: { limit: 500 } as never })).items as Prompt[],
  });
  const rows = own.data ? overridesOf(own.data, global.data) : [];
  const [confirm, setConfirm] = useState<PromptOverride | null>(null);
  const remove = useMutation({
    mutationFn: (o: PromptOverride) =>
      api.ops.deletePrompt({ params: { id: project.id, name: o.name } }, { ifVersion: o.version }),
    onSuccess: () => setConfirm(null),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['prompts'] });
      void qc.invalidateQueries({ queryKey: ['harness'] });
    },
  });

  return (
    <Card>
      <CardHeader title="Prompt overrides" right={<span className="font-mono">{rows.length || ''}</span>} />
      {own.error ? (
        <ErrorLine className="px-4 py-3 text-[13px]">{errorMessage(own.error)}</ErrorLine>
      ) : !own.data ? (
        <Note>Loading…</Note>
      ) : rows.length === 0 ? (
        <Note>No overrides — this project runs with the global prompts.</Note>
      ) : (
        <ul className="divide-y divide-bd" aria-label="Prompt overrides">
          {rows.map((o) => (
            <li key={o.name} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 px-4 py-2 text-[12px]">
              <span className="min-w-0 font-mono text-[13px] font-semibold [overflow-wrap:anywhere]">{o.name}</span>
              <span className="font-mono text-tx3">{`v${o.version}`}</span>
              {o.builderMode ? <Pill tone="blue">builder mode</Pill> : null}
              {o.agent_editable ? <Pill tone="yellow">agent-editable</Pill> : null}
              {!o.hasGlobal && global.data ? <Pill>project only</Pill> : null}
              <span className="min-w-0 truncate text-tx3">{ago(o.updated_at)}</span>
              <span className="flex-1" />
              <Button
                onClick={() => {
                  remove.reset();
                  setConfirm(o);
                }}
                label={o.hasGlobal ? `Reset ${o.name} to global` : `Delete ${o.name}`}
                disabled={remove.isPending || !global.data}
                title={!global.data ? 'Checking the global prompts…' : undefined}
              >
                {o.hasGlobal ? 'Reset to global' : 'Delete'}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {global.error ? (
        <ErrorLine className="px-4 pb-3 text-[12px]">{`Global prompts: ${errorMessage(global.error)}`}</ErrorLine>
      ) : null}
      {confirm ? (
        <Dialog
          title={
            confirm.hasGlobal ? `Reset the ${confirm.name} prompt to global?` : `Delete the ${confirm.name} prompt?`
          }
          onClose={() => setConfirm(null)}
          actions={
            <>
              <Button onClick={() => setConfirm(null)}>Cancel</Button>
              <Button kind="primary" disabled={remove.isPending} onClick={() => remove.mutate(confirm)}>
                {remove.isPending
                  ? confirm.hasGlobal
                    ? 'Resetting…'
                    : 'Deleting…'
                  : confirm.hasGlobal
                    ? 'Reset to global'
                    : 'Delete'}
              </Button>
            </>
          }
        >
          {confirm.hasGlobal
            ? `The project's own ${confirm.name} prompt (v${confirm.version}) is deleted and the project uses the global ${confirm.name} prompt again. Its versions stay in the activity log.`
            : `The project's ${confirm.name} prompt (v${confirm.version}) is deleted. There is no global prompt of that name, so nothing replaces it. Its versions stay in the activity log.`}
          {remove.error ? <ErrorLine className="mt-2">{errorMessage(remove.error)}</ErrorLine> : null}
        </Dialog>
      ) : null}
    </Card>
  );
}
