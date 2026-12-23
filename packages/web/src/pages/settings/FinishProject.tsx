/** Danger zone › Mark as done (VM-2819): closes a finished project after a confirmation; a done one can be reopened. */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Project } from '@vibem/shared';
import { useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { projectKey } from '../../ui/projects.js';
import { Card, CardHeader, ErrorLine } from '../../ui/kit.js';
import { Button, Dialog } from '../controls.js';

export function FinishProjectCard({ project }: { project: Project }) {
  const client = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const refresh = (p: Project) => {
    client.setQueryData(projectKey(p.slug), p);
    void client.invalidateQueries({ queryKey: ['projects'] });
  };
  const reopen = useMutation({
    mutationFn: () => api.ops.resumeProject({ params: { id: project.id } }),
    onSuccess: refresh,
  });
  const finish = useMutation({
    mutationFn: () => api.ops.completeProject({ params: { id: project.id } }),
    onSuccess: (p) => {
      refresh(p);
      setConfirming(false);
    },
  });
  // An archived project is unarchived first (the card below); the master refuses archived → done.
  if (project.status !== 'active' && project.status !== 'paused' && project.status !== 'done') return null;
  const done = project.status === 'done';
  return (
    <Card>
      <CardHeader title={done ? 'Project is done' : 'Mark as done'} />
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <p className="min-w-0 flex-1 text-[13px] text-tx2">
          {done
            ? 'No new runs start and its schedules are skipped. Reopen makes it active again.'
            : 'For a finished project: no new runs start and its schedules are skipped. You can reopen it any time.'}
        </p>
        {done ? (
          <Button onClick={() => reopen.mutate()} disabled={reopen.isPending}>
            {reopen.isPending ? 'Reopening…' : 'Reopen'}
          </Button>
        ) : (
          <Button onClick={() => setConfirming(true)}>Mark as done…</Button>
        )}
      </div>
      {reopen.error ? <ErrorLine className="px-4 pb-3">{errorMessage(reopen.error)}</ErrorLine> : null}
      {confirming ? (
        <FinishDialog
          project={project}
          pending={finish.isPending}
          error={finish.error ? errorMessage(finish.error) : null}
          onClose={() => {
            setConfirming(false);
            finish.reset();
          }}
          onConfirm={() => finish.mutate()}
        />
      ) : null}
    </Card>
  );
}

export function FinishDialog({
  project,
  pending,
  error,
  onClose,
  onConfirm,
}: {
  project: Pick<Project, 'name' | 'definition_of_done'>;
  pending: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog
      title={`Mark ${project.name} as done?`}
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={pending} onClick={onConfirm}>
            {pending ? 'Marking…' : 'Mark as done'}
          </Button>
        </>
      }
    >
      <ul className="list-disc space-y-1 pl-5">
        <li>No new runs or chats start, by hand or automatically.</li>
        <li>Its schedules are skipped.</li>
        <li>Runs already working finish.</li>
        <li>Tasks, memory, repos and settings stay as they are.</li>
      </ul>
      {project.definition_of_done.trim() ? (
        <div className="mt-3">
          <p className="text-[12px] text-tx3">Its definition of done</p>
          <p dir="auto" className="mt-1 max-h-48 overflow-y-auto whitespace-pre-wrap text-tx [overflow-wrap:anywhere]">
            {project.definition_of_done}
          </p>
        </div>
      ) : null}
      <p className="mt-3">Reopen makes it active again.</p>
      {error ? <ErrorLine className="mt-2">{error}</ErrorLine> : null}
    </Dialog>
  );
}
