/**
 * Takeover (SPEC §6.6, task 81): "Take over" a running dev/test/merge run — the agent stops, its session is kept and
 * the project loop pauses; the owner talks to the same provider session (`POST /runs/:id/input`) and "Release"s it
 * (the session ends, its commits merge, the loop resumes).
 */
import type { MessageAttachment, Run } from '@vibem/shared';
import { AttachButtons, AttachmentTray, DropOverlay, useComposerAttachments } from '../../ui/Attachments.js';
import { Hand, LogOut, Send } from 'lucide-react';
import { useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { Button, Dialog } from '../controls.js';
import { shortRun } from './model.js';
import { useRunAction } from './RunStop.js';

const WORK_MODES = new Set(['dev', 'test', 'merge']);

/** A running work run with a provider session can be taken over. */
export function canTakeover(run: Pick<Run, 'mode' | 'status' | 'takeover' | 'session_ref'>): boolean {
  return WORK_MODES.has(run.mode) && run.status === 'running' && !run.takeover && Boolean(run.session_ref);
}

/** A taken-over run that has not ended takes the owner's messages and can be released. */
export function isTakenOver(run: Pick<Run, 'status' | 'takeover'>): boolean {
  return run.takeover && ['starting', 'running', 'idle'].includes(run.status);
}

export function TakeoverButton({ run }: { run: Run }) {
  const [open, setOpen] = useState(false);
  const take = useRunAction<void>(run, () => api.ops.takeoverRun({ params: { id: run.id } }));
  return (
    <>
      <Button onClick={() => setOpen(true)} title="Stop the agent and continue its session yourself">
        <Hand size={13} aria-hidden="true" />
        Take over
      </Button>
      {open ? (
        <Dialog
          title={`Take over ${shortRun(run.id)}?`}
          onClose={() => setOpen(false)}
          actions={
            <>
              <Button onClick={() => setOpen(false)}>Cancel</Button>
              <Button
                kind="primary"
                disabled={take.isPending}
                onClick={() => take.mutate(undefined, { onSuccess: () => setOpen(false) })}
              >
                Take over
              </Button>
            </>
          }
        >
          <p>
            The agent is interrupted, its session and worktree are kept and the project&apos;s loop pauses. Your
            messages continue the same session; Release ends it and its commits merge like a run&apos;s.
          </p>
          {take.error ? <p className="mt-2 text-red">{errorMessage(take.error)}</p> : null}
        </Dialog>
      ) : null}
    </>
  );
}

export function ReleaseButton({ run }: { run: Run }) {
  const [open, setOpen] = useState(false);
  const release = useRunAction<void>(run, () => api.ops.releaseRun({ params: { id: run.id } }));
  return (
    <>
      <Button kind="primary" onClick={() => setOpen(true)} title="End the session; the loop resumes">
        <LogOut size={13} aria-hidden="true" />
        Release
      </Button>
      {open ? (
        <Dialog
          title={`Release ${shortRun(run.id)}?`}
          onClose={() => setOpen(false)}
          actions={
            <>
              <Button onClick={() => setOpen(false)}>Keep it</Button>
              <Button
                kind="primary"
                disabled={release.isPending}
                onClick={() => release.mutate(undefined, { onSuccess: () => setOpen(false) })}
              >
                Release
              </Button>
            </>
          }
        >
          <p>The session ends, what it committed merges like a run&apos;s work and the project loop resumes.</p>
          {release.error ? <p className="mt-2 text-red">{errorMessage(release.error)}</p> : null}
        </Dialog>
      ) : null}
    </>
  );
}

/** The owner's message box of a taken-over run (sticky under the transcript like the steer box). */
export function TakeoverBox({ run }: { run: Run }) {
  const [text, setText] = useState('');
  const att = useComposerAttachments();
  const say = useRunAction<{ text: string; attachments?: MessageAttachment[] }>(run, (body) =>
    api.ops.inputRun({ params: { id: run.id }, body }),
  );
  const starting = run.status === 'starting';
  const send = () => {
    const t = text.trim();
    if ((!t && att.drafts.length === 0) || starting || att.busy || att.problem) return;
    const attachments = att.payload();
    say.mutate(
      { text: t, ...(attachments.length ? { attachments } : {}) },
      {
        onSuccess: () => {
          setText('');
          att.clear();
        },
      },
    );
  };
  return (
    <form
      className="sticky bottom-0 z-10 flex flex-col gap-1 border-t border-bd bg-bg pt-2 pb-1 max-md:shadow-[0_28px_0_0_var(--bg)]"
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
      {...att.dropProps}
    >
      <DropOverlay att={att} />
      <AttachmentTray att={att} />
      <div className="flex gap-2">
        <AttachButtons att={att} disabled={starting} />
        <input
          aria-label="Message"
          value={text}
          maxLength={20_000}
          onChange={(e) => setText(e.target.value)}
          onPaste={att.onPaste}
          placeholder="Continue the session — you have taken over"
          className="h-9 min-w-0 flex-1 rounded-md border border-ac bg-s1 px-2.5 text-[13px] text-tx placeholder:text-tx3 max-md:h-11"
        />
        <Button
          type="submit"
          kind="primary"
          disabled={
            (!text.trim() && att.drafts.length === 0) || att.busy || Boolean(att.problem) || say.isPending || starting
          }
          label="Send"
        >
          <Send size={14} aria-hidden="true" />
        </Button>
      </div>
      {say.error ? (
        <p className="text-[12px] text-red">{errorMessage(say.error)}</p>
      ) : (
        <p className="text-[11px] text-tx3">
          {run.status === 'idle'
            ? 'The session waits for you; your message resumes it.'
            : starting
              ? 'Resuming the session…'
              : 'Your message goes straight into the session.'}{' '}
          The project loop is paused until you release the run.
        </p>
      )}
    </form>
  );
}
