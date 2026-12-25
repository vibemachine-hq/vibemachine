/**
 * Takeover (SPEC §6.6, task 81): "Take over" a running dev/test/merge run — the agent stops, its session is kept and
 * the project loop pauses; the owner talks to the same provider session (`POST /runs/:id/input`) and "Release"s it
 * (the session ends, its commits merge, the loop resumes).
 */
import type { MessageAttachment, Run } from '@vibem/shared';
import { useComposerAttachments } from '../../ui/Attachments.js';
import { draftSent, useDraft } from '../../ui/drafts.js';
import { Composer } from '../../ui/Composer.js';
import { Hand, LogOut } from 'lucide-react';
import { useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { openClean } from '../../lib/openClean.js';
import { Button, Dialog } from '../controls.js';
import { shortRun } from './model.js';
import { useRunAction } from './RunStop.js';
import { ErrorLine } from '../../ui/kit.js';

const WORK_MODES = new Set(['dev', 'test', 'merge']);

/** A running work run with a provider session can be taken over. */
export function canTakeover(run: Pick<Run, 'mode' | 'status' | 'takeover' | 'session_ref'>): boolean {
  return WORK_MODES.has(run.mode) && run.status === 'running' && !run.takeover && Boolean(run.session_ref);
}

/** A taken-over run that has not ended takes the owner's messages and can be released. */
export function isTakenOver(run: Pick<Run, 'status' | 'takeover'>): boolean {
  return run.takeover && ['starting', 'running', 'idle'].includes(run.status);
}

/** `link`: in the read-only banner's sentence (VM-2743); the header has the button. */
export function TakeoverButton({ run, link = false }: { run: Run; link?: boolean }) {
  const [open, setOpen] = useState(false);
  const take = useRunAction<void>(run, () => api.ops.takeoverRun({ params: { id: run.id } }));
  const show = () => {
    openClean(take);
    setOpen(true);
  };
  return (
    <>
      {link ? (
        <button
          type="button"
          onClick={show}
          // Another name than the header's button, the visible words first (WCAG 2.5.3).
          aria-label="Take over from the agent"
          title="Stop the agent and continue its session yourself"
          className="font-semibold text-blue hover:underline"
        >
          Take over
        </button>
      ) : (
        <Button onClick={show} title="Stop the agent and continue its session yourself">
          <Hand size={13} aria-hidden="true" />
          Take over
        </Button>
      )}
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
          {take.error ? <ErrorLine className="mt-2">{errorMessage(take.error)}</ErrorLine> : null}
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
      <Button
        kind="primary"
        onClick={() => {
          openClean(release);
          setOpen(true);
        }}
        title="End the session; the loop resumes"
      >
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
          {release.error ? <ErrorLine className="mt-2">{errorMessage(release.error)}</ErrorLine> : null}
        </Dialog>
      ) : null}
    </>
  );
}

/** The owner's message box of a taken-over run (sticky under the transcript like the steer box). */
export function TakeoverBox({ run }: { run: Run }) {
  const target = `takeover:${run.id}`;
  const [text, setText] = useDraft(target);
  const att = useComposerAttachments(target);
  const say = useRunAction<{ text: string; attachments?: MessageAttachment[] }>(run, async (body) => {
    const files = att.ids();
    const updated = await api.ops.inputRun({ params: { id: run.id }, body });
    void draftSent(target, { text: body.text, files });
    return updated;
  });
  const starting = run.status === 'starting';
  const send = () => {
    const attachments = att.payload();
    say.mutate({ text: text.trim(), ...(attachments.length ? { attachments } : {}) });
  };
  return (
    <Composer
      className="sticky bottom-0 z-10 border-t border-bd bg-bg pt-2 pb-1 max-md:shadow-[0_28px_0_0_var(--bg)]"
      value={text}
      onChange={setText}
      onSend={send}
      att={att}
      busy={say.isPending || starting}
      running={run.status !== 'idle'}
      accent
      rows={1}
      placeholder="Continue the session — you have taken over"
      note={`${
        run.status === 'idle'
          ? 'The session waits for you; your message resumes it.'
          : starting
            ? 'Resuming the session…'
            : 'Your message goes straight into the session.'
      } The project loop is paused until you release the run.`}
      error={say.error ? errorMessage(say.error) : null}
    />
  );
}
