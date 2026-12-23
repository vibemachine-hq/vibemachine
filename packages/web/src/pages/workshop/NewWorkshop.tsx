/**
 * New → Workshop (task 331, SPEC §17.34, DESIGN `NewWorkshop`): one sentence is enough — the name is derived from it,
 * the folder and its repo are created automatically and the first chat opens with the sentence. Existing repos (an
 * upstream tool) can be attached as read-only references, fetched fresh before every chat and runbook run. The first
 * message takes attachments like every chat composer (task 551: paste, drop or pick screenshots and files). When a step
 * after the creation fails, "Try again" goes on from it and the message waits as a draft in the workshop (VM-2593).
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Project, Run } from '@vibem/shared';
import { TEXT_LIMITS } from '@vibem/shared';
import { slugify } from '@vibem/shared/light';
import { Plus, X } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { AttachButtons, AttachmentTray, DropOverlay, useComposerAttachments } from '../../ui/Attachments.js';
import { dropDraft, keepDraft, newChatDraft } from '../../ui/drafts.js';
import { PROJECTS_KEY } from '../../ui/projects.js';
import { Button, Dialog } from '../controls.js';
import { ErrorLine } from '../../ui/kit.js';

const FILLER = new Set([
  'a',
  'an',
  'the',
  'my',
  'our',
  'please',
  'i',
  'want',
  'to',
  'need',
  "i'd",
  'like',
  'let',
  "let's",
]);

/**
 * A short name from the sentence: up to five words after leading filler ("Please clean up the TCL TV over adb" →
 * "Clean up the TCL TV"), capitalised, no trailing punctuation; at most 60 characters.
 */
export function workshopName(sentence: string): string {
  const first = sentence.trim().split(/[.!?\n:;]/)[0] ?? '';
  const words = first.split(/\s+/).filter(Boolean);
  while (words.length > 1 && FILLER.has(words[0]!.toLowerCase())) words.shift();
  let name = words
    .slice(0, 5)
    .join(' ')
    .replace(/[,\-–—]+$/, '');
  if (name.length > 60) name = name.slice(0, 60).replace(/\s+\S*$/, '');
  return name ? name[0]!.toUpperCase() + name.slice(1) : '';
}

type RepoRow = { url: string; path: string; ref: string; attached?: boolean };

/** The repo's name and default target path from its URL ("…/universal-android-debloater.git" → that name). */
export function repoNameOf(url: string): string {
  const last =
    url
      .trim()
      .replace(/\/+$/, '')
      .split(/[/:]/)
      .pop()
      ?.replace(/\.git$/, '') ?? '';
  return last.slice(0, 64) || 'repo';
}

/** What the two ways on do after a failed step, naming the repos that are not attached. */
export function afterFailure(missing: readonly string[]): string {
  const repos = missing.length ? ` Not attached yet: ${missing.join(', ')}.` : '';
  return `Try again goes on from the failed step. Open workshop keeps your message there as a draft.${repos}`;
}

const INPUT =
  'h-10 w-full rounded-md border border-bd bg-bg px-3 text-[13px] text-tx placeholder:text-tx3 disabled:text-tx3';

export function NewWorkshopDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [text, setText] = useState('');
  const att = useComposerAttachments();
  const [name, setName] = useState<string | null>(null);
  const [repos, setRepos] = useState<RepoRow[]>([]);
  const [step, setStep] = useState<string | null>(null);
  // Created; when a later step fails, the next try goes on from that step instead of creating a second one.
  const [created, setCreated] = useState<Project | null>(null);
  const derived = workshopName(text);
  const shownName = created?.name ?? (name ?? derived).trim();
  const missing = repos.filter((r) => r.url.trim() && !r.attached);
  // After the project exists: attach the repos, then open the first chat with the sentence.
  const attachAndChat = async (projectId: string, doing: (what: string) => void): Promise<Run> => {
    for (const r of missing) {
      doing(`attaching ${repoNameOf(r.url)}`);
      await api.ops.createRepo({
        params: { id: projectId },
        body: {
          name: repoNameOf(r.url),
          role: 'reference',
          remote: r.url.trim(),
          path: r.path.trim() || `tools/${repoNameOf(r.url)}`,
          ...(r.ref.trim() ? { default_branch: r.ref.trim() } : {}),
        },
      });
      setRepos((rs) => rs.map((x) => (x === r ? { ...x, attached: true } : x)));
    }
    doing('starting the first chat');
    return (await api.ops.startChat({
      params: { id: projectId },
      body: { text: text.trim(), ...(att.drafts.length ? { attachments: att.payload() } : {}) },
    })) as Run;
  };
  const create = useMutation({
    mutationFn: async () => {
      let project = created;
      if (!project) {
        setStep('Creating the workshop…');
        project = await api.ops.createProject({ body: { name: shownName, kind: 'workshop' } });
        setCreated(project);
        void qc.invalidateQueries({ queryKey: PROJECTS_KEY });
      }
      let current = '';
      const doing = (what: string) => {
        current = what;
        setStep(`${what[0]!.toUpperCase()}${what.slice(1)}…`);
      };
      try {
        return { project, chat: await attachAndChat(project.id, doing) };
      } catch (err) {
        // Kept at once: also for a dialog closed meanwhile and a reload.
        await keepDraft(newChatDraft(project.id), text, att.drafts);
        throw new Error(`“${project.name}” was created, but ${current} failed: ${errorMessage(err)}`, { cause: err });
      }
    },
    onSuccess: ({ project, chat }) => {
      void dropDraft(newChatDraft(project.id));
      void qc.invalidateQueries({ queryKey: PROJECTS_KEY });
      onClose();
      void navigate(`/projects/${encodeURIComponent(project.slug)}/chats/${chat.id}`);
    },
    onError: () => setStep(null),
  });
  const failed = created !== null && !create.isPending;
  // Leaving after a failed step: the message goes along as it reads now.
  const leave = async (open: boolean) => {
    if (failed) await keepDraft(newChatDraft(created.id), text, att.drafts);
    onClose();
    if (open && created) void navigate(`/projects/${encodeURIComponent(created.slug)}`);
  };
  const setRow = (i: number, patch: Partial<RepoRow>) =>
    setRepos((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const problem = !text.trim() ? null : !shownName ? 'Give the workshop a name.' : null;
  return (
    <Dialog
      title="New workshop"
      wide
      onClose={() => void leave(false)}
      actions={
        <>
          {failed ? (
            <Button disabled={att.busy} onClick={() => void leave(true)}>
              Open workshop
            </Button>
          ) : (
            <Button onClick={onClose}>Cancel</Button>
          )}
          <Button
            kind="primary"
            disabled={!text.trim() || problem !== null || att.busy || Boolean(att.problem) || create.isPending}
            onClick={() => create.mutate()}
          >
            {create.isPending ? (step ?? 'Creating…') : created ? 'Try again' : 'Create & start chat'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-[12px] text-tx2">
        <p className="text-tx3">Chat-first, for ad-hoc or rare work — no backlog or autonomous loop.</p>
        <div className="relative flex flex-col gap-1" {...att.dropProps}>
          <DropOverlay att={att} />
          <label className="flex flex-col gap-1">
            What do you want to do? One sentence is enough.
            <textarea
              value={text}
              rows={3}
              maxLength={20_000}
              autoFocus
              onChange={(e) => setText(e.target.value)}
              onPaste={att.onPaste}
              placeholder="Clean up the living-room TV over adb: remove bloatware and ads, keep Netflix and YouTube working."
              className="min-h-[80px] w-full resize-y rounded-md border border-ac bg-bg px-3 py-2 text-[13px] text-tx placeholder:text-tx3"
            />
          </label>
          <AttachmentTray att={att} />
          <div className="flex items-center gap-2">
            <AttachButtons att={att} disabled={create.isPending} />
            <span className="text-tx3">Screenshots and files go with the first message — paste or drop them here.</span>
          </div>
        </div>
        <label className="flex flex-col gap-1">
          Name
          <input
            value={created?.name ?? name ?? derived}
            disabled={created !== null}
            maxLength={TEXT_LIMITS.name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Named after your sentence"
            className={INPUT}
          />
          <span className="text-tx3">
            {created ? (
              <>
                Created in folder <span className="font-mono text-tx2">{created.slug}</span>
              </>
            ) : shownName ? (
              <>
                Folder <span className="font-mono text-tx2">{slugify(shownName)}</span> and its repo are created
                automatically · the first chat opens right away
              </>
            ) : (
              'The folder and its repo are created automatically; the first chat opens right away.'
            )}
          </span>
        </label>
        <fieldset disabled={create.isPending} className="flex min-w-0 flex-col gap-2">
          <legend className="mb-1">Attach existing repos (optional) — fetched before every chat and runbook</legend>
          {repos.map((r, i) => (
            <div
              key={i}
              className="grid min-w-0 grid-cols-[minmax(0,2.2fr)_minmax(0,1.2fr)_minmax(0,0.8fr)_auto] items-center gap-2 max-md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]"
            >
              <input
                value={r.url}
                disabled={r.attached}
                onChange={(e) => setRow(i, { url: e.target.value })}
                placeholder="https://github.com/owner/tool.git"
                aria-label={`Repo ${i + 1} URL`}
                className={`${INPUT} font-mono max-md:col-span-3`}
              />
              <input
                value={r.path}
                disabled={r.attached}
                onChange={(e) => setRow(i, { path: e.target.value })}
                placeholder={r.url.trim() ? `tools/${repoNameOf(r.url)}` : 'target path'}
                aria-label={`Repo ${i + 1} path`}
                className={`${INPUT} font-mono`}
              />
              <input
                value={r.ref}
                disabled={r.attached}
                onChange={(e) => setRow(i, { ref: e.target.value })}
                placeholder="main"
                aria-label={`Repo ${i + 1} ref`}
                className={`${INPUT} font-mono`}
              />
              {r.attached ? (
                <span className="text-green">attached</span>
              ) : (
                <Button
                  square
                  label={`Remove repo ${i + 1}`}
                  onClick={() => setRepos((rs) => rs.filter((_, j) => j !== i))}
                >
                  <X size={13} aria-hidden="true" />
                </Button>
              )}
            </div>
          ))}
          <span>
            <Button onClick={() => setRepos((rs) => [...rs, { url: '', path: '', ref: '' }])}>
              <Plus size={13} aria-hidden="true" /> Add repo
            </Button>
          </span>
          {repos.length ? (
            <span className="text-tx3">
              Attached read-only: the agent keeps its own tweaks as files in the workshop folder.
            </span>
          ) : null}
        </fieldset>
        {problem ? (
          <p className="text-yellow">{problem}</p>
        ) : create.error ? (
          <ErrorLine className="break-words">{errorMessage(create.error)}</ErrorLine>
        ) : null}
        {failed && create.error ? (
          <p role="status" className="break-words">
            {afterFailure(missing.map((r) => repoNameOf(r.url)))}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
