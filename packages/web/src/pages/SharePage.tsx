/**
 * The share sheet (task VM-1780): what another app shared to the installed PWA (`lib/share.ts`) becomes a task draft
 * (a backlog task: title from the text, the text as details, the images attached) or a message to the project's
 * controller with the images as attachments. The project picked last is preselected.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Project, Run, Task } from '@vibem/shared';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { api, errorMessage } from '../lib/api.js';
import {
  dropShare,
  isEmptyShare,
  isShareId,
  lastShareProject,
  leftOutNote,
  readShare,
  rememberShareProject,
  shareBodyOf,
  shareFromQuery,
  taskTitleOf,
  type SharedContent,
} from '../lib/share.js';
import { useDocumentTitle } from '../shell/Shell.js';
import { AttachButtons, AttachmentTray, useComposerAttachments } from '../ui/Attachments.js';
import { LoadError, Note } from '../ui/kit.js';
import { useProjects } from '../ui/projects.js';
import { taskHref } from '../ui/TaskRef.js';
import { duplicateCandidates } from './board/model.js';
import { AREA, Button, INPUT, Segmented } from './controls.js';

/** A task draft that exists already, in the project it was created in. */
type Draft = { project: Project; task: Pick<Task, 'id' | 'key'> };
type Target = 'task' | 'controller';
const TARGET_LABELS: Record<Target, string> = { task: 'Task draft', controller: 'Controller message' };

const FAILED: Record<string, string> = {
  'no-worker':
    'The share reached VibeMachine before its app was ready, so the files were lost. Open VibeMachine once, then share again.',
};

export function SharePage() {
  useDocumentTitle('Share');
  const [params] = useSearchParams();
  const id = params.get('id');
  const failed = params.get('failed');
  const [shared, setShared] = useState<SharedContent | null>(() => (isShareId(id) ? null : shareFromQuery(params)));
  const [gone, setGone] = useState(false);
  useEffect(() => {
    if (!isShareId(id)) return;
    let live = true;
    void readShare(id).then((s) => {
      if (!live) return;
      if (!s) setGone(true);
      setShared(s ?? shareFromQuery(new URLSearchParams()));
    });
    return () => {
      live = false;
    };
  }, [id]);

  return (
    <div className="mx-auto flex max-w-[560px] flex-col gap-3">
      <header>
        <h2 className="text-[18px] font-[650]">Share to VibeMachine</h2>
        <p className="text-[13px] text-tx2">
          Turn what you shared into a task draft or a message to a project's controller.
        </p>
      </header>
      {failed ? (
        <p role="alert" className="rounded-md border border-red p-3 text-[13px] text-red">
          {FAILED[failed] ?? 'The share could not be read. Share it again.'}
        </p>
      ) : null}
      {gone ? (
        <Note>This share was already sent or is older than a day. Start from the text below or share again.</Note>
      ) : null}
      {shared ? (
        <ShareForm shared={shared} shareId={isShareId(id) ? id : null} explained={gone || !!failed} />
      ) : (
        <Note>Reading the share…</Note>
      )}
    </div>
  );
}

export function ShareForm({
  shared,
  shareId,
  explained,
  unfinished = null,
}: {
  shared: SharedContent;
  shareId: string | null;
  /** A notice above says why the sheet is empty already. */
  explained: boolean;
  /** Start with a draft that still lacks its files (tests). */
  unfinished?: Draft | null;
}) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const uid = useId();
  const projects = useProjects();
  const choices = useMemo(
    () => (projects.data ?? []).filter((p) => !p.internal && p.status === 'active'),
    [projects.data],
  );
  const [projectId, setProjectId] = useState('');
  useEffect(() => {
    if (projectId || choices.length === 0) return;
    const last = lastShareProject();
    setProjectId(choices.find((p) => p.id === last)?.id ?? choices[0]!.id);
  }, [choices, projectId]);
  // A draft whose files failed to attach (VM-2643): its fields are saved and locked, a retry only attaches the files.
  const [draft, setDraft] = useState<Draft | null>(unfinished);
  const project = draft?.project ?? choices.find((p) => p.id === projectId) ?? null;

  const [target, setTarget] = useState<Target>('task');
  const [title, setTitle] = useState(() => taskTitleOf(shared));
  const [text, setText] = useState(() => shareBodyOf(shared) || shared.title);
  const att = useComposerAttachments(null, null);
  const added = useRef(false);
  const { add } = att;
  useEffect(() => {
    if (added.current || shared.files.length === 0) return;
    added.current = true;
    void add(shared.files);
  }, [add, shared.files]);

  const finish = async (p: Project, to: string) => {
    rememberShareProject(p.id);
    if (shareId) await dropShare(shareId);
    void navigate(to);
  };

  const send = useMutation({
    mutationFn: async ({ p, allowDuplicate = false }: { p: Project; allowDuplicate?: boolean }): Promise<string> => {
      const attachments = att.payload();
      if (target === 'task') {
        const task =
          draft?.task ??
          ((await api.ops.createTask({
            params: { id: p.id },
            body: {
              title: title.trim(),
              ...(text.trim() ? { description: text.trim() } : {}),
              status: 'backlog',
              ...(allowDuplicate ? { allow_duplicate: true } : {}),
            },
          })) as Task);
        if (attachments.length) {
          try {
            await api.ops.addTaskAttachments({ params: { id: task.id }, body: { attachments } });
          } catch (err) {
            setDraft({ project: p, task });
            void client.invalidateQueries({ queryKey: ['tasks'] });
            throw new Error(
              `${task.key} was created, but its files were not attached (${errorMessage(err)}) — try again.`,
              { cause: err },
            );
          }
        }
        void client.invalidateQueries({ queryKey: ['tasks'] });
        return taskHref({ project_slug: p.slug, key: task.key });
      }
      (await api.ops.sayProjectController({
        params: { id: p.id },
        body: { text: text.trim(), ...(attachments.length ? { attachments } : {}) },
      })) as Run;
      return `/projects/${encodeURIComponent(p.slug)}/controller`;
    },
    onSuccess: (to, { p }) => void finish(p, to),
  });

  const problem =
    att.problem ??
    (!project
      ? null
      : draft
        ? null
        : target === 'task'
          ? title.trim()
            ? null
            : 'A task draft needs a title.'
          : text.trim() || att.drafts.length
            ? null
            : 'A message needs text or a file.');
  const busy = send.isPending || att.busy;
  const leftOut = leftOutNote(shared);
  // Open tasks with the same title (a screenshot shared twice): listed, "Create anyway" repeats with allow_duplicate.
  const duplicates = target === 'task' ? duplicateCandidates(send.error) : null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (project && !problem && !busy) send.mutate({ p: project });
  };
  const discard = async () => {
    if (draft) return finish(draft.project, taskHref({ project_slug: draft.project.slug, key: draft.task.key }));
    if (shareId) await dropShare(shareId);
    void navigate('/');
  };

  // Offline the list is not asked for until the connection is back; then it loads by itself.
  const unloaded = projects.error
    ? 'Projects not loaded'
    : projects.fetchStatus === 'paused'
      ? 'Offline: waiting for the connection'
      : 'Loading projects…';
  if (projects.data && choices.length === 0) {
    return <Note>There is no active project to share to yet. Create a project first.</Note>;
  }
  return (
    <form onSubmit={submit} className="flex flex-col gap-3 rounded-lg border border-bd bg-s1 p-4 max-md:p-3">
      {isEmptyShare(shared) && !explained && !leftOut ? (
        <Note>Nothing was shared: write the text yourself or attach files.</Note>
      ) : null}
      <label className="flex flex-col gap-1 text-[13px]" htmlFor={`${uid}-project`}>
        <span className="text-tx2">Project</span>
        <select
          id={`${uid}-project`}
          className={INPUT}
          value={draft?.project.id ?? projectId}
          disabled={!projects.data || !!draft}
          onChange={(e) => setProjectId(e.currentTarget.value)}
        >
          {projects.data ? null : <option value="">{unloaded}</option>}
          {choices.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      {projects.error && !projects.data ? (
        <div className="[&>p]:p-0">
          <LoadError
            what="the projects"
            error={projects.error}
            retrying={projects.isFetching}
            onRetry={() => void projects.refetch()}
          />
        </div>
      ) : null}
      <Segmented
        label="Send as"
        value={target}
        options={['task', 'controller'] as const}
        labels={TARGET_LABELS}
        onChange={setTarget}
        disabled={!!draft}
        fill
      />
      {target === 'task' ? (
        <label className="flex flex-col gap-1 text-[13px]" htmlFor={`${uid}-title`}>
          <span className="text-tx2">Title</span>
          <input
            id={`${uid}-title`}
            className={`${INPUT} read-only:opacity-60`}
            value={title}
            readOnly={!!draft}
            maxLength={200}
            onChange={(e) => setTitle(e.currentTarget.value)}
          />
        </label>
      ) : null}
      <label className="flex flex-col gap-1 text-[13px]" htmlFor={`${uid}-text`}>
        <span className="text-tx2">{target === 'task' ? 'Details' : 'Message'}</span>
        <textarea
          id={`${uid}-text`}
          className={`${AREA} min-h-28 read-only:opacity-60`}
          value={text}
          readOnly={!!draft}
          rows={5}
          onChange={(e) => setText(e.currentTarget.value)}
          onPaste={att.onPaste}
        />
      </label>
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2 text-[13px] text-tx2">
          <AttachButtons att={att} disabled={busy} />
          <span>
            {att.drafts.length ? `${att.drafts.length} attached` : 'No files'}
            {att.drafts.length > att.limits.max_files ? (
              <span className="text-yellow">{`, at most ${att.limits.max_files} can be sent`}</span>
            ) : null}
          </span>
        </div>
        {leftOut ? <p className="text-[13px] text-yellow">{leftOut}</p> : null}
        <AttachmentTray att={att} />
      </div>
      <p className="text-[12px] text-tx3">
        {draft
          ? `The title and details are saved in ${draft.task.key}. To change them, open the task.`
          : target === 'task'
            ? 'The task is created in the backlog of the project: review it there and move it to ready.'
            : "The message goes to the project's controller chat, with the files attached."}
      </p>
      {duplicates && project ? (
        <div role="alert" className="flex flex-col gap-1.5 text-[13px]" data-testid="duplicate-warning">
          <p className="text-yellow">This looks like an open task. Create the draft anyway?</p>
          <ul className="flex flex-col gap-1">
            {duplicates.map((c) => (
              <li key={c.key} className="flex min-w-0 gap-2">
                <a
                  href={taskHref({ project_slug: project.slug, key: c.key })}
                  className="shrink-0 font-mono text-blue hover:underline"
                >
                  {c.key}
                </a>
                <span className="min-w-0 break-words">{c.title}</span>
                <span className="shrink-0 text-tx3">{c.status}</span>
              </li>
            ))}
          </ul>
          <div>
            <Button onClick={() => send.mutate({ p: project, allowDuplicate: true })} disabled={busy}>
              Create anyway
            </Button>
          </div>
        </div>
      ) : send.error ? (
        <p role="alert" className="text-[13px] text-red">
          {errorMessage(send.error)}
        </p>
      ) : problem && project && problem !== att.problem ? (
        <p className="text-[12px] text-tx3">{problem}</p>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2 max-md:flex-col-reverse">
        {draft && !att.drafts.length ? null : (
          <Button onClick={() => void discard()} disabled={send.isPending}>
            {draft ? `Open ${draft.task.key} without the files` : 'Discard'}
          </Button>
        )}
        <Button kind="primary" type="submit" disabled={!project || !!problem || busy}>
          {send.isPending
            ? 'Sending…'
            : draft
              ? att.drafts.length
                ? `Attach the files to ${draft.task.key}`
                : `Open ${draft.task.key}`
              : target === 'task'
                ? 'Create task draft'
                : 'Send to the controller'}
        </Button>
      </div>
    </form>
  );
}
