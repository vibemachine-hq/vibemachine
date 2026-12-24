/**
 * The line on every page of an archived or done project (VM-2716): that nothing starts there, and the button that makes it
 * active again (workshops have no other one in their header).
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Project } from '@vibem/shared';
import { Archive } from 'lucide-react';
import { api, errorMessage } from '../lib/api.js';
import { ErrorLine } from '../ui/kit.js';
import { isPutAway, projectKey, reactivateLabel, reactivateVerb } from '../ui/projects.js';
import { Button } from './controls.js';

/** In place of a composer's placeholder: why no message can be written, with the word of the button. */
export const putAwayComposer = (project: Pick<Project, 'status'>): string =>
  `The project is ${project.status}: ${reactivateVerb(project)} it to write here.`;

export function ProjectPutAwayLine({ project }: { project: Project }) {
  const qc = useQueryClient();
  const reactivate = useMutation({
    mutationFn: () => api.ops.resumeProject({ params: { id: project.id } }),
    onSuccess: (p) => {
      qc.setQueryData(projectKey(p.slug), p);
      void qc.invalidateQueries({ queryKey: ['projects'] });
      void qc.invalidateQueries({ queryKey: ['schedules'] });
    },
  });
  if (!isPutAway(project)) return null;
  return (
    <section
      aria-label={`Project ${project.status}`}
      data-testid="project-put-away"
      className="flex min-w-0 flex-col gap-1 rounded-md border border-bd bg-s2 px-3 py-1.5 text-[13px]"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Archive size={14} className="shrink-0 text-tx3" aria-hidden="true" />
        <p className="min-w-0 flex-1 text-tx2">
          <span className="font-semibold text-tx">{project.status === 'done' ? 'Done.' : 'Archived.'}</span> Nothing
          starts here until you {reactivateVerb(project)} it: no runs, schedules, rules, pipelines or chats.
        </p>
        <Button disabled={reactivate.isPending} onClick={() => reactivate.mutate()}>
          {reactivateLabel(project.status)}
        </Button>
      </div>
      {reactivate.error ? <ErrorLine>{errorMessage(reactivate.error)}</ErrorLine> : null}
    </section>
  );
}
