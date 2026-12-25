/**
 * Notes of a task in the drawer (task VM-879): append-only, signed remarks and evidence that runs, controllers and the
 * owner add to any task of the project (`vibem task note`), newest first — who (the run's mode and short id, linked to
 * the run), when, the text. The owner adds one with the composer below the list. Notes are never edited or deleted.
 * Render it with `key={task.id}`: an add in flight or its error belongs to one task.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Project, Task, TaskNote } from '@vibem/shared';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { draftSent, useDraft } from '../../ui/drafts.js';
import { entityHref } from '../../ui/EntityLink.js';
import { ago, fullTime } from '../../ui/format.js';
import { ErrorLine, ModePill } from '../../ui/kit.js';
import { TaskKeyText } from '../../ui/TaskRef.js';
import { AREA, Button } from '../controls.js';
import { shortRun } from '../runs/model.js';

export const taskNotesKey = (id: string) => ['tasks', id, 'notes'] as const;

/** Who wrote a note, in words: `owner`, `project controller`, `Controller`, else the actor as stored. */
export function noteAuthor(n: Pick<TaskNote, 'actor' | 'run_id'>): string {
  if (n.run_id) return shortRun(n.run_id);
  if (n.actor === 'owner') return 'owner';
  if (n.actor === 'controller:global') return 'Controller';
  if (n.actor.startsWith('controller')) return 'project controller';
  return n.actor;
}

export function TaskNotes({
  task,
  project,
  section,
}: {
  task: Task;
  project: Pick<Project, 'slug'>;
  section: (title: string, right: ReactNode, body: ReactNode) => ReactNode;
}) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: taskNotesKey(task.id),
    queryFn: async () => (await api.ops.getTaskNotes({ params: { id: task.id } })).items,
  });
  // Each task keeps its own unsent note (VM-2622): it can never end up on the next task opened in the drawer.
  const target = `task-note:${task.id}`;
  const [text, setText] = useDraft(target);
  const add = useMutation({
    mutationFn: async () => {
      await api.ops.addTaskNote({ params: { id: task.id }, body: { text: text.trim() } });
      void draftSent(target, { text, files: [] });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: taskNotesKey(task.id) });
    },
  });
  const notes = q.data ?? [];
  return section(
    'Notes',
    <span className="font-mono normal-case">{notes.length || ''}</span>,
    <div className="flex flex-col gap-2">
      {q.error ? (
        <ErrorLine className="text-[13px]">{errorMessage(q.error)}</ErrorLine>
      ) : notes.length === 0 ? (
        <p className="text-[13px] text-tx3">{q.isPending ? 'Loading…' : 'No notes yet.'}</p>
      ) : (
        <ul className="flex flex-col gap-2" aria-label="Task notes">
          {notes.map((n) => (
            <li key={n.id} className="min-w-0 rounded-md bg-s2 px-2.5 py-2">
              <div className="mb-1 flex min-w-0 flex-wrap items-center gap-1.5 text-[11px] text-tx3">
                {n.run_mode ? <ModePill mode={n.run_mode} /> : null}
                {n.run_id ? (
                  <Link
                    to={entityHref({
                      kind: 'run',
                      project: project.slug,
                      id: n.run_id,
                      mode: n.run_mode ?? undefined,
                    })}
                    className="font-mono text-tx2 hover:underline"
                  >
                    {noteAuthor(n)}
                  </Link>
                ) : (
                  <span className="text-tx2">{noteAuthor(n)}</span>
                )}
                <span title={fullTime(n.created_at)}>{ago(n.created_at)}</span>
              </div>
              <p className="text-[13px] break-words whitespace-pre-wrap text-tx">
                <TaskKeyText text={n.text} />
              </p>
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex flex-col gap-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) add.mutate();
        }}
      >
        <label htmlFor={`task-note-${task.id}`} className="sr-only">
          Add a note
        </label>
        <textarea
          id={`task-note-${task.id}`}
          value={text}
          rows={2}
          placeholder="Add a note (evidence, a remark); notes cannot be edited later"
          onChange={(e) => setText(e.target.value)}
          className={AREA}
        />
        {add.error ? <ErrorLine className="text-[12px]">{errorMessage(add.error)}</ErrorLine> : null}
        <div className="flex justify-end">
          <Button kind="primary" type="submit" disabled={!text.trim() || add.isPending}>
            {add.isPending ? 'Adding…' : 'Add note'}
          </Button>
        </div>
      </form>
    </div>,
  );
}
