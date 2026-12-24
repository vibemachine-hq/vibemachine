/**
 * The line on every page of a project in the trash (VM-2600): that it is there, until when, and Restore. The master
 * freezes such a project (only reads, restore and purge), so its pages offer no new tasks, runs, chats or messages.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Project } from '@vibem/shared';
import { Trash2 } from 'lucide-react';
import { api, errorMessage } from '../lib/api.js';
import { fullTime } from '../ui/format.js';
import { ErrorLine } from '../ui/kit.js';
import { projectKey } from '../ui/projects.js';
import { Button } from './controls.js';

/** In place of a composer's placeholder: why no message can be written. */
export const TRASHED_COMPOSER = 'The project is in the trash: restore it to write here.';

export const inTrash = (project: Pick<Project, 'status'>): boolean => project.status === 'deleted';

export function ProjectTrashLine({ project }: { project: Project }) {
  const qc = useQueryClient();
  const restore = useMutation({
    mutationFn: () => api.ops.restoreProject({ params: { id: project.id } }) as Promise<Project>,
    onSuccess: (p) => {
      qc.setQueryData(projectKey(p.slug), p);
      void qc.invalidateQueries({ queryKey: ['projects'] });
    },
  });
  if (!inTrash(project)) return null;
  return (
    <section
      aria-label="Project in the trash"
      data-testid="project-trash"
      className="flex min-w-0 flex-col gap-1 rounded-md border border-yellow bg-[color-mix(in_srgb,var(--yellow)_8%,var(--bg))] px-3 py-1.5 text-[13px]"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Trash2 size={14} className="shrink-0 text-yellow" aria-hidden="true" />
        <p className="min-w-0 flex-1 text-tx2">
          <span className="font-semibold text-tx">
            {project.purge_at ? `In the trash until ${fullTime(project.purge_at)}.` : 'In the trash.'}
          </span>{' '}
          Then it is deleted for good. Restore it to change anything here.
        </p>
        <Button disabled={restore.isPending} onClick={() => restore.mutate()}>
          {restore.isPending ? 'Restoring…' : 'Restore'}
        </Button>
      </div>
      {restore.error ? <ErrorLine>{errorMessage(restore.error)}</ErrorLine> : null}
    </section>
  );
}
