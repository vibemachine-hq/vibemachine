/**
 * Share to VibeMachine (VM-1780): where a share from another app lands (`/share?id=<id>`, see `lib/share.ts`). One small
 * sheet: pick a project, then a **task draft** (a `backlog` task — title from the shared text, the text and link as its
 * description, the files attached) or a **message to the project controller** (text, link and files). The share is
 * dropped from the service worker's cache once sent; the page then opens the task or the controller chat.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Project, Task } from '@vibem/shared';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, errorMessage } from '../lib/api.js';
import {
  dropShare,
  isShareId,
  LAST_SHARE_PROJECT,
  readShare,
  shareDraft,
  shareMessage,
  type SharedItem,
} from '../lib/share.js';
import { duplicateCandidates } from './board/model.js';
import { AttachButtons, AttachmentTray, DropOverlay, useComposerAttachments } from '../ui/Attachments.js';
import { Card, CardHeader, EmptyState } from '../ui/kit.js';
import { useProjects } from '../ui/projects.js';
import { useLiveSearchParams } from '../ui/searchParams.js';
import { taskHref } from '../ui/TaskRef.js';
import { AREA, Button, INPUT, Segmented } from './controls.js';

export type ShareTarget = 'task' | 'controller';

/** The projects a share can go to: product projects (a workshop has no backlog or controller of its own). */
export function shareProjects(projects: readonly Project[]): Project[] {
  return projects.filter((p) => p.kind !== 'workshop' && !p.internal);
}

/** The project offered first: the one used last when it still exists, else the first. */
export function initialShareProject(projects: readonly Project[], last: string | null): string {
  return projects.find((p) => p.id === last)?.id ?? projects[0]?.id ?? '';
}

function lastProject(): string | null {
  try {
    return localStorage.getItem(LAST_SHARE_PROJECT);
  } catch {
    return null;
  }
}

export function SharePage() {
  const [params] = useLiveSearchParams();
  const id = params.get('id');
  const shared = useQuery({
    queryKey: ['share', id],
    queryFn: async () => (isShareId(id) ? await readShare(id) : null),
    enabled: isShareId(id),
    staleTime: Infinity,
    retry: false,
  });
  if (params.get('error') || params.get('missed')) {
    return (
      <EmptyState title="The share did not arrive">
        {params.get('missed')
          ? 'The app was not ready to take it (its offline part was not running yet). Share it again.'
          : 'The shared content could not be read. Share it again, or paste it into a task or chat.'}{' '}
        <Link className="text-ac" to="/">
          Open the dashboard
        </Link>
      </EmptyState>
    );
  }
  if (isShareId(id) && shared.isPending) return <p className="p-4 text-[13px] text-tx3">Reading the share…</p>;
  if (!shared.data) {
    return (
      <EmptyState title="Nothing to share">
        {shared.error
          ? `The share could not be read: ${errorMessage(shared.error)}.`
          : 'This share was sent already or opened in another browser. Share from another app to VibeMachine to start here.'}{' '}
        <Link className="text-ac" to="/">
          Open the dashboard
        </Link>
      </EmptyState>
    );
  }
  return <ShareSheet id={id!} item={shared.data} />;
}

function ShareSheet({ id, item }: { id: string; item: SharedItem }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const all = useProjects();
  const projects = shareProjects(all.data ?? []);
  const [projectId, setProjectId] = useState('');
  useEffect(() => {
    if (!projectId && projects.length) setProjectId(initialShareProject(projects, lastProject()));
  }, [projectId, projects]);
  const project = projects.find((p) => p.id === projectId) ?? null;
  const [target, setTarget] = useState<ShareTarget>('task');
  const draft = shareDraft({ ...item, files: item.files });
  const [title, setTitle] = useState(draft.title);
  const [description, setDescription] = useState(draft.description);
  const [message, setMessage] = useState(() => shareMessage(item));
  const att = useComposerAttachments(null, null);
  // The shared files become attachments once (prepared like a pasted file: limits, downscaled images).
  const added = useRef(false);
  useEffect(() => {
    if (added.current || item.files.length === 0) return;
    added.current = true;
    void att.add(item.files);
  }, [att, item.files]);
  // A task the draft created whose attachments then failed: the button opens it instead of creating a second one.
  const [created, setCreated] = useState<Task | null>(null);
  const done = async (to: string) => {
    try {
      localStorage.setItem(LAST_SHARE_PROJECT, projectId);
    } catch {
      // private mode: the next share starts with the first project
    }
    await dropShare(id).catch(() => undefined);
    void navigate(to, { replace: true });
  };
  const send = useMutation({
    mutationFn: async ({ allowDuplicate = false }: { allowDuplicate?: boolean } = {}): Promise<string> => {
      if (!project) throw new Error('Pick a project.');
      const attachments = att.drafts.length ? att.payload() : [];
      if (target === 'controller') {
        await api.ops.sayProjectController({
          params: { id: project.id },
          body: { text: message.trim(), ...(attachments.length ? { attachments } : {}) },
        });
        return `/projects/${encodeURIComponent(project.slug)}/controller`;
      }
      const task =
        created ??
        ((await api.ops.createTask({
          params: { id: project.id },
          body: {
            title: title.trim(),
            ...(description.trim() ? { description: description.trim() } : {}),
            status: 'backlog',
            ...(allowDuplicate ? { allow_duplicate: true } : {}),
          },
        })) as Task);
      void qc.invalidateQueries({ queryKey: ['tasks'] });
      if (attachments.length) {
        try {
          await api.ops.addTaskAttachments({ params: { id: task.id }, body: { attachments } });
        } catch (err) {
          setCreated(task);
          throw new Error(`${task.key} was created, but its files could not be attached: ${errorMessage(err)}`, {
            cause: err,
          });
        }
      }
      return taskHref({ project_slug: project.slug, key: task.key });
    },
    onSuccess: (to) => void done(to),
  });
  const problem = !project
    ? 'Pick a project.'
    : target === 'task'
      ? !title.trim()
        ? 'Give the task a title.'
        : null
      : !message.trim() && att.drafts.length === 0
        ? 'Write a message or attach a file.'
        : null;
  const busy = send.isPending || att.busy;
  // Open tasks the draft looks like (VM-1021): listed, and "Create anyway" repeats with allow_duplicate.
  const duplicates = target === 'task' ? duplicateCandidates(send.error) : null;
  return (
    <div className="mx-auto flex w-full max-w-[640px] min-w-0 flex-col gap-3">
      <Card>
        <CardHeader title="Share to VibeMachine" />
        <div className="relative flex flex-col gap-3 p-4 text-[12px] text-tx2" {...att.dropProps}>
          <DropOverlay att={att} />
          <label className="flex flex-col gap-1">
            Project
            {all.isPending ? (
              <span className="text-tx3">Loading projects…</span>
            ) : projects.length === 0 ? (
              <span className="text-tx3">
                No project yet.{' '}
                <Link className="text-ac" to="/projects">
                  Create one first
                </Link>
                .
              </span>
            ) : (
              <select
                aria-label="Project"
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
                className={INPUT}
                disabled={busy || created !== null}
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            )}
          </label>
          <Segmented
            label="Share as"
            value={target}
            options={['task', 'controller'] as const}
            labels={{ task: 'New task draft', controller: 'Message to the controller' }}
            onChange={setTarget}
            disabled={busy || created !== null}
            fill
          />
          {target === 'task' ? (
            <>
              <label className="flex flex-col gap-1">
                Title
                <input
                  value={title}
                  maxLength={200}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="What should be done?"
                  className={INPUT}
                  disabled={created !== null}
                />
              </label>
              <label className="flex flex-col gap-1">
                Description
                <textarea
                  value={description}
                  rows={5}
                  onChange={(e) => setDescription(e.target.value)}
                  onPaste={att.onPaste}
                  className={AREA}
                  disabled={created !== null}
                />
              </label>
              <span className="text-tx3">
                The task goes to the backlog: no run picks it up until you move it to ready.
              </span>
            </>
          ) : (
            <label className="flex flex-col gap-1">
              Message
              <textarea
                value={message}
                rows={6}
                onChange={(e) => setMessage(e.target.value)}
                onPaste={att.onPaste}
                className={AREA}
              />
              <span className="text-tx3">
                Delivered to the project controller’s chat; it starts the controller if idle.
              </span>
            </label>
          )}
          <AttachmentTray att={att} />
          <div className="flex items-center gap-2">
            <AttachButtons att={att} disabled={busy || created !== null} />
            <span className="text-tx3">
              {item.files.length
                ? `${item.files.length} shared file${item.files.length === 1 ? '' : 's'} attached.`
                : 'Add screenshots or files.'}
            </span>
          </div>
          {duplicates && project ? (
            <div role="alert" className="flex flex-col gap-1.5 text-[13px]" data-testid="duplicate-warning">
              <p className="text-yellow">This looks like an open task. Create it anyway?</p>
              <ul className="flex flex-col gap-1">
                {duplicates.map((c) => (
                  <li key={c.key} className="flex min-w-0 gap-2">
                    <Link
                      to={taskHref({ project_slug: project.slug, key: c.key })}
                      className="shrink-0 font-mono text-blue hover:underline"
                    >
                      {c.key}
                    </Link>
                    <span className="min-w-0 break-words">{c.title}</span>
                    <span className="shrink-0 text-tx3">{c.status}</span>
                  </li>
                ))}
              </ul>
              <div>
                <Button onClick={() => send.mutate({ allowDuplicate: true })} disabled={busy}>
                  Create anyway
                </Button>
              </div>
            </div>
          ) : send.error ? (
            <p role="alert" className="text-red">
              {errorMessage(send.error)}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button onClick={() => void dropShare(id).then(() => navigate('/', { replace: true }))} disabled={busy}>
              Discard
            </Button>
            {created && project ? (
              <Button
                kind="primary"
                onClick={() => void done(taskHref({ project_slug: project.slug, key: created.key }))}
              >
                Open {created.key}
              </Button>
            ) : null}
            <Button
              kind="primary"
              disabled={busy || problem !== null || Boolean(att.problem)}
              title={problem ?? att.problem ?? undefined}
              onClick={() => send.mutate({})}
            >
              {send.isPending
                ? 'Sending…'
                : created
                  ? 'Attach again'
                  : target === 'task'
                    ? 'Create task draft'
                    : 'Send to controller'}
            </Button>
          </div>
        </div>
      </Card>
    </div>
  );
}
