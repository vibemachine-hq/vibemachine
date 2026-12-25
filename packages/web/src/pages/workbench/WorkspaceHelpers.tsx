/**
 * Workspace terminal helpers (decision 66, task 497): the banner explaining what survives a workspace terminal (repo
 * changes: committed and merged when it ends; system changes: gone with the container) and the two ways to make a
 * system change permanent — add a Nix package to the project's list (`POST /packages`, every node installs it), or
 * ask the project controller to turn the commands typed in this terminal (its shell history) into
 * `.vibemachine/Dockerfile` lines for review — with screenshots or files attached like any controller message (task 551).
 */
import { useMutation } from '@tanstack/react-query';
import type { Project, Terminal } from '@vibem/shared';
import { useEffect, useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { AttachButtons, AttachmentTray, DropOverlay, useComposerAttachments } from '../../ui/Attachments.js';
import { Note, LoadError } from '../../ui/kit.js';
import { Button, Dialog } from '../controls.js';

/** The controller message asking for Dockerfile lines (exported for tests). */
export function dockerfileRequest(terminal: Pick<Terminal, 'id' | 'branch'>, commands: readonly string[]): string {
  return [
    `Please turn the commands I ran in my workspace terminal ${terminal.id.slice(-8).toLowerCase()}` +
      `${terminal.branch ? ` (branch ${terminal.branch})` : ''} into lines for this project's .vibemachine/Dockerfile, ` +
      'so the environment keeps them for every run and terminal.',
    'Keep only what changes the system (packages, tools, global config); skip edits to the repo, exploration and ' +
      'one-off commands. Prefer the project image conventions, commit the Dockerfile change on its own branch and ask ' +
      'me to review it before it is merged.',
    '',
    '```sh',
    ...commands,
    '```',
  ].join('\n');
}

export function WorkspaceBanner({ terminal, project }: { terminal: Terminal; project: Project }) {
  const [open, setOpen] = useState<'package' | 'dockerfile' | null>(null);
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-[#2A303A] px-3 py-1.5 text-[12px] text-[#A9B1BD]">
      <span className="min-w-0 flex-1 max-md:basis-full">
        Repo changes are committed and merged when this terminal ends. Installed packages and other system changes
        vanish with its container.
      </span>
      <button
        type="button"
        onClick={() => setOpen('package')}
        className="h-7 rounded-md border border-[#2A303A] bg-[#1A1E24] px-2.5 text-[12px] text-[#E7E9EC] max-md:h-10"
      >
        Add package permanently
      </button>
      <button
        type="button"
        onClick={() => setOpen('dockerfile')}
        className="h-7 rounded-md border border-[#2A303A] bg-[#1A1E24] px-2.5 text-[12px] text-[#E7E9EC] max-md:h-10"
      >
        Move my commands into the Dockerfile
      </button>
      {open === 'package' ? <AddPackageDialog project={project} onClose={() => setOpen(null)} /> : null}
      {open === 'dockerfile' ? (
        <DockerfileDialog terminal={terminal} project={project} onClose={() => setOpen(null)} />
      ) : null}
    </div>
  );
}

function AddPackageDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const [attrs, setAttrs] = useState('');
  const list = attrs.split(/[\s,]+/).filter(Boolean);
  const add = useMutation({
    mutationFn: () => api.ops.addPackages({ body: { attrs: list, project: project.id } as never }),
  });
  return (
    <Dialog
      title="Add package permanently"
      onClose={onClose}
      actions={
        add.isSuccess ? (
          <Button kind="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button kind="primary" disabled={list.length === 0 || add.isPending} onClick={() => add.mutate()}>
              {add.isPending ? 'Adding…' : 'Add to the project'}
            </Button>
          </>
        )
      }
    >
      <div className="flex flex-col gap-2">
        <p>
          Nix packages of {project.name}: every node installs them, and every run and terminal of the project has them
          on its PATH. A terminal that is already open sees them once the node finished installing.
        </p>
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx2">Packages (nixpkgs attributes)</span>
          <input
            autoFocus
            value={attrs}
            onChange={(e) => setAttrs(e.target.value)}
            placeholder="jq ripgrep postgresql_16"
            className="h-8 rounded-md border border-bd bg-s1 px-2 font-mono text-[12px] max-md:h-11"
          />
        </label>
        {add.isSuccess ? <Note tone="green">Added — the nodes are installing them.</Note> : null}
        {add.error ? <Note tone="red">{errorMessage(add.error)}</Note> : null}
      </div>
    </Dialog>
  );
}

/** The Workbench quick-ask to the project controller (exported for tests). */
export function DockerfileDialog({
  terminal,
  project,
  onClose,
}: {
  terminal: Terminal;
  project: Project;
  onClose: () => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const history = useMutation({
    mutationFn: async () =>
      ((await api.ops.getTerminalHistory({ params: { id: terminal.id } })) as { lines: string[] }).lines,
    onSuccess: (lines) => setText((t) => t ?? lines.join('\n')),
  });
  const load = history.mutate;
  useEffect(() => load(), [load]);
  const commands = (text ?? '').split('\n').filter((l) => l.trim() !== '');
  const att = useComposerAttachments();
  const ask = useMutation({
    mutationFn: () =>
      api.ops.sayProjectController({
        params: { id: project.id },
        body: {
          text: dockerfileRequest(terminal, commands),
          ...(att.drafts.length ? { attachments: att.payload() } : {}),
        },
      }),
  });
  return (
    <Dialog
      size="wide"
      title="Move my commands into the Dockerfile"
      onClose={onClose}
      actions={
        ask.isSuccess ? (
          <Button kind="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              kind="primary"
              disabled={commands.length === 0 || att.busy || Boolean(att.problem) || ask.isPending}
              onClick={() => ask.mutate()}
            >
              {ask.isPending ? 'Sending…' : 'Ask the controller'}
            </Button>
          </>
        )
      }
    >
      <div className="relative flex flex-col gap-2" {...att.dropProps}>
        <DropOverlay att={att} />
        <p>
          The commands typed in this terminal. Remove what should not become part of the image; the project controller
          turns the rest into <code className="font-mono">.vibemachine/Dockerfile</code> lines on a branch for your
          review.
        </p>
        {history.isPending ? <Note>Reading the shell history…</Note> : null}
        {history.error ? <LoadError what="the shell history" error={history.error} onRetry={() => load()} /> : null}
        {text !== null ? (
          <textarea
            aria-label="Commands"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onPaste={att.onPaste}
            rows={10}
            spellCheck={false}
            className="min-h-[160px] w-full rounded-md border border-bd bg-s1 p-2 font-mono text-[12px] text-tx"
          />
        ) : null}
        <AttachmentTray att={att} />
        {ask.isSuccess ? null : (
          <div className="flex items-center gap-2">
            <AttachButtons att={att} disabled={ask.isPending} />
            <span className="text-[12px] text-tx3">
              Add a screenshot or file for context — or paste / drop it here.
            </span>
          </div>
        )}
        {text !== null && commands.length === 0 ? (
          <Note>No commands yet — type them in the terminal first (bash shells only).</Note>
        ) : null}
        {ask.isSuccess ? (
          <Note tone="green">Sent to the project controller — follow it on the Controller tab.</Note>
        ) : null}
        {ask.error ? <Note tone="red">{errorMessage(ask.error)}</Note> : null}
      </div>
    </Dialog>
  );
}
