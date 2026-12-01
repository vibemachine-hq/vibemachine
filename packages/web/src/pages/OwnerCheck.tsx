/**
 * Owner checks in the inbox (task VM-139, VM-113 part 4): an `owner_task` item made by `vibem task wait-owner` shows its
 * steps as a checklist (ticks kept in this browser per item), what the run already verified, and two answers —
 * **Done — it works** (the task is done) and **Failed** with a note of what was seen (the task goes back to ready with
 * it). Discuss opens the controller like any item.
 */
import { TaskKeyText } from '../ui/TaskRef.js';
import type { InboxItem } from '@vibem/shared';
import { Check, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

export interface OwnerCheckParts {
  steps: string[];
  verified: { by: string; text: string } | null;
  /** Anything else in the context (the answer hint is dropped). */
  rest: string;
}

const STEP = /^\s*(?:(?:[-*•]|\d+[.)])\s+(?:\[[ xX]?\]\s+)?|\[[ xX]?\]\s+)/;
/** The answer hint `wait-owner` appends; the buttons say it already. */
const HINT = /\n*Answer \*\*Done\*\*[\s\S]*$/;

/** Steps of a `## Steps for the owner` text: list items (continuation lines join the item), else one per line. */
export function stepsOf(text: string): string[] {
  const lines = text.split('\n');
  if (!lines.some((l) => STEP.test(l))) return lines.map((l) => l.trim()).filter(Boolean);
  const out: string[] = [];
  for (const line of lines) {
    if (STEP.test(line)) out.push(line.replace(STEP, '').trim());
    else if (line.trim() && out.length) out[out.length - 1] = `${out[out.length - 1]}\n${line.trim()}`;
    else if (line.trim()) out.push(line.trim());
  }
  return out.filter(Boolean);
}

/** The sections `wait-owner` writes (master `TaskService.waitOwner`); a context without them is all `rest`. */
export function ownerCheckParts(context: string): OwnerCheckParts {
  const sections = context.split(/^(?=## )/m);
  let steps: string[] = [];
  let verified: OwnerCheckParts['verified'] = null;
  const rest: string[] = [];
  for (const s of sections) {
    const head = /^## (.+)\n?/.exec(s);
    const body = (head ? s.slice(head[0].length) : s).replace(HINT, '').trim();
    if (head && /^Steps for the owner/i.test(head[1]!)) steps = stepsOf(body);
    else if (head && /^Already verified by /i.test(head[1]!)) {
      verified = { by: head[1]!.replace(/^Already verified by /i, '').trim(), text: body };
    } else if (body) rest.push(head ? `${head[0].trim()}\n${body}` : body);
  }
  return { steps, verified, rest: rest.join('\n\n') };
}

const storeKey = (id: string) => `vm-owner-check-${id}`;

function loadTicks(id: string): number[] {
  try {
    const v = JSON.parse(localStorage.getItem(storeKey(id)) ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((n): n is number => typeof n === 'number') : [];
  } catch {
    return [];
  }
}

/** The steps as a checklist (read-only once the item is answered), and what the run verified. */
export function OwnerChecklist({ item, parts }: { item: Pick<InboxItem, 'id' | 'status'>; parts: OwnerCheckParts }) {
  const [ticks, setTicks] = useState<number[]>([]);
  useEffect(() => setTicks(loadTicks(item.id)), [item.id]);
  const open = item.status === 'open';
  const toggle = (i: number) => {
    const next = ticks.includes(i) ? ticks.filter((t) => t !== i) : [...ticks, i];
    setTicks(next);
    try {
      localStorage.setItem(storeKey(item.id), JSON.stringify(next));
    } catch {
      /* private mode: ticks stay in memory */
    }
  };
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {parts.steps.length ? (
        <div className="flex min-w-0 flex-col gap-1.5">
          <p className="text-[12px] text-tx3">
            {open
              ? `${ticks.filter((t) => t < parts.steps.length).length} of ${parts.steps.length} checked — ticks stay in this browser`
              : `${parts.steps.length} step${parts.steps.length === 1 ? '' : 's'}`}
          </p>
          <ol className="flex min-w-0 flex-col gap-1" aria-label="Steps">
            {parts.steps.map((step, i) => (
              <li key={i} className="min-w-0">
                <label
                  className={`flex min-w-0 items-start gap-2.5 rounded-md bg-s2 px-3 py-2 text-[13px] leading-[1.45] max-md:min-h-11 max-md:text-[14px] ${open ? 'cursor-pointer hover:bg-s3' : ''}`}
                >
                  <input
                    type="checkbox"
                    className="mt-0.5 size-4 shrink-0 accent-[var(--ac)] max-md:size-5"
                    checked={ticks.includes(i)}
                    disabled={!open}
                    onChange={() => toggle(i)}
                  />
                  <span className="min-w-0 flex-1 break-words whitespace-pre-wrap [overflow-wrap:anywhere]">
                    <span className="mr-1.5 font-mono text-[11px] text-tx3">{i + 1}.</span>
                    <TaskKeyText text={step} />
                  </span>
                </label>
              </li>
            ))}
          </ol>
        </div>
      ) : null}
      {parts.verified ? (
        <div className="min-w-0 rounded-md border border-bd px-3 py-2 text-[12px] text-tx2">
          <p className="mb-1 font-semibold">
            Already verified by <span className="font-mono">{parts.verified.by}</span>
          </p>
          <p className="break-words whitespace-pre-wrap [overflow-wrap:anywhere]">
            <TaskKeyText text={parts.verified.text} />
          </p>
        </div>
      ) : null}
      {parts.rest ? (
        <div className="rounded-md bg-s2 p-3 text-[13px] leading-[1.45] break-words whitespace-pre-wrap">
          <TaskKeyText text={parts.rest} />
        </div>
      ) : null}
    </div>
  );
}

/** Done — it works / Failed (with a required note of what was seen). */
export function OwnerCheckAnswer({
  busy,
  onAnswer,
}: {
  busy: boolean;
  onAnswer: (option: 'done' | 'failed', note: string) => void;
}) {
  const [note, setNote] = useState('');
  const [needNote, setNeedNote] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const failed = () => {
    if (!note.trim()) {
      setNeedNote(true);
      area.current?.focus();
      return;
    }
    onAnswer('failed', note.trim());
  };
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="grid grid-cols-2 gap-2" role="group" aria-label="Result">
        <button
          type="button"
          disabled={busy}
          onClick={() => onAnswer('done', note.trim())}
          className="inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md border border-ac bg-ac px-3 text-[13px] font-semibold text-ac-tx hover:bg-ac2 disabled:opacity-60 max-md:min-h-12 max-md:text-[14px]"
        >
          <Check size={16} aria-hidden /> Done — it works
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={failed}
          className="inline-flex min-h-9 items-center justify-center gap-1.5 rounded-md border border-bd bg-s2 px-3 text-[13px] hover:bg-s3 disabled:opacity-60 max-md:min-h-12 max-md:text-[14px]"
        >
          <X size={16} aria-hidden /> Failed
        </button>
      </div>
      <label className="flex flex-col gap-1 text-[12px] text-tx2">
        <span>What you saw (needed for Failed)</span>
        <textarea
          ref={area}
          value={note}
          onChange={(e) => {
            setNote(e.target.value);
            if (e.target.value.trim()) setNeedNote(false);
          }}
          rows={3}
          aria-invalid={needNote || undefined}
          placeholder="e.g. step 2 printed 'connection refused'"
          className={`w-full min-w-0 resize-y rounded-md border bg-s1 px-3 py-2 text-[13px] text-tx max-md:text-[16px] ${needNote ? 'border-red' : 'border-bd'}`}
        />
        {needNote ? (
          <span role="alert" className="text-[12px] text-red">
            Say what failed — the note goes into the task's handoff.
          </span>
        ) : null}
      </label>
      <p className="text-[12px] text-tx3">
        Done finishes the linked task; Failed sends it back to ready with your note.
      </p>
    </div>
  );
}
