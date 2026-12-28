/**
 * Standalone task page (task VM-1017): `/projects/<slug>/tasks/<KEY>` shows what the Board's task drawer shows —
 * facts, actions, description, acceptance, handoff, notes and the folded rows, in the same order — in the page instead of a side panel, so it can sit in its own window beside the board. Links to
 * other tasks stay on this page; Edit opens the same form; deleting the task returns to the board.
 */
import { useQuery } from '@tanstack/react-query';
import type { Project, Task } from '@vibem/shared';
import { ArrowLeft, Pencil } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, isNotFound } from '../../lib/api.js';
import { EmptyState, QueryRefreshError, StatusPill, QueryLoadError } from '../../ui/kit.js';
import { Skeleton } from '../../ui/Skeleton.js';
import { useMilestones } from './BoardPage.js';
import { newestTask, wholeTask } from './boardData.js';
import { useBoardTasks } from './useBoard.js';
import { LaneContext, laneIndex, useLanes } from './Lanes.js';
import { taskKey } from './model.js';
import { DrawerBody, TaskQuestions } from './TaskDrawer.js';
import { TaskFormDialog } from './TaskForm.js';
import { inOtherProject, OwnProjectRedirect } from '../OwnProject.js';
import { taskPageHref } from './taskRuns.js';

export function TaskPage({ project, taskRef }: { project: Project; taskRef: string }) {
  const navigate = useNavigate();
  const [editing, setEditing] = useState<Task | null>(null);
  // The form's pickers offer every task.
  const tasks = useBoardTasks(project.id, { older: editing !== null });
  const milestones = useMilestones(project.id);
  const lanes = useLanes(project.id);
  const all = tasks.data ?? [];
  const listed = all.find((t) => t.key === taskRef || t.id === taskRef);
  const q = useQuery({
    queryKey: taskKey(taskRef),
    queryFn: () => api.ops.getTask({ params: { id: taskRef } }) as Promise<Task>,
    placeholderData: wholeTask(listed),
  });
  const task = newestTask(q.data, listed);
  const ms = [...(milestones.data ?? [])].sort((a, b) => a.order - b.order);
  const board = `/projects/${encodeURIComponent(project.slug)}/board`;
  // A task of another project (a stale or hand-edited link) opens under its own project (VM-2092).
  if (inOtherProject(project, q.data)) {
    return (
      <OwnProjectRedirect owner={q.data!.project_id} what="This task" hrefOf={(p) => taskPageHref(p, q.data!.key)} />
    );
  }

  return (
    <LaneContext.Provider value={laneIndex(lanes.data ?? [])}>
      <article
        aria-label="Task page"
        className="mx-auto flex w-full max-w-[960px] min-w-0 flex-col rounded-lg border border-bd bg-s1"
      >
        <header className="flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b border-bd px-4 py-1.5">
          <Link
            to={task ? `${board}?task=${encodeURIComponent(task.key)}` : board}
            className="-ml-2 inline-flex h-8 items-center gap-1 rounded-md px-2 text-[13px] text-tx2 hover:bg-s2 hover:text-tx max-md:h-11"
          >
            <ArrowLeft size={14} aria-hidden="true" /> Board
          </Link>
          <span className="font-mono text-[12px] text-tx2">{task?.key ?? taskRef}</span>
          {task ? <StatusPill status={task.status} /> : null}
          {task ? (
            <button
              type="button"
              aria-label="Edit task"
              onClick={() => setEditing(task)}
              className="ml-auto flex size-8 items-center justify-center rounded-md text-tx2 hover:bg-s2 hover:text-tx max-md:size-11"
            >
              <Pencil size={14} aria-hidden="true" />
            </button>
          ) : null}
        </header>
        <QueryRefreshError what="this task" q={q} />
        {task ? (
          <TaskQuestions task={task} project={project} onDeleted={() => void navigate(board)}>
            <DrawerBody
              task={task}
              project={project}
              all={all}
              milestones={ms}
              onOpen={(key) => void navigate(taskPageHref(project, key))}
            />
          </TaskQuestions>
        ) : q.error ? (
          <div className="p-4">
            <EmptyState title={isNotFound(q.error) ? 'Task not found' : 'Task not loaded'}>
              {isNotFound(q.error) ? (
                <>
                  There is no task “<span className="font-mono text-[12px] break-all">{taskRef}</span>” in{' '}
                  {project.name}.
                </>
              ) : (
                <QueryLoadError what="the task" q={q} />
              )}{' '}
              <Link className="text-blue hover:underline" to={board}>
                Back to the board
              </Link>
            </EmptyState>
          </div>
        ) : (
          <Skeleton cards={[6]} bare />
        )}
      </article>
      {editing ? (
        <TaskFormDialog
          project={project}
          task={editing}
          all={all}
          milestones={ms}
          onClose={() => setEditing(null)}
          onSaved={(t) => {
            setEditing(null);
            if (t.key !== taskRef) void navigate(taskPageHref(project, t.key), { replace: true });
          }}
        />
      ) : null}
    </LaneContext.Provider>
  );
}
