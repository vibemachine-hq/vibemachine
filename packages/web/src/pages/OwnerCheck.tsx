/**
 * Owner checks in the inbox (task VM-139, VM-113 part 4): an `owner_task` item made by `vibem task wait-owner` shows its
 * steps as a checklist (ticks kept in this browser per item) under one box with what the run tested, and two answers —
 * **Done — it works** (the task is done) and **Failed** with a note of what was seen (the task goes back to ready with
 * it). Discuss opens the controller like any item.
 */
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api.js';
import { useCopied } from '../ui/clipboard.js';
import { splitInlineCode } from '../ui/CodeText.js';
import { TaskKeyText } from '../ui/TaskRef.js';
import {
  OWNER_CHECK_VERIFIED_IN,
  OWNER_CHECK_VERIFIED_IN_LABELS,
  type Artifact,
  type InboxItem,
  type OwnerCheckVerifiedIn,
} from '@vibem/shared';
import { Check, Copy, X } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { contentUrl } from './runs/contentUrl.js';
import { RASTER_IMAGE } from '../ui/Pictures.js';
import { openPictures } from '../ui/pictureViewer.js';

export interface OwnerCheckParts {
  steps: string[];
  verified: { by: string; text: string } | null;
  /**
   * `## How to get this build` (task VM-276): where the work is (run branch or merged) and, for a branch, the commands
   * that test it in a throwaway worktree.
   */
  build: { text: string; commands: string | null } | null;
  /**
   * `## Evidence` (task VM-1662): where the run checked it first (`verified_in`), its artifact or run-log reference (or
   * why nothing could) and what is left for the owner. Null on items made before it.
   */
  evidence: OwnerCheckEvidence | null;
  /** `## Why a run could not do it` (task VM-3124); null = the steps need a person. */
  cannot: string | null;
  /** Anything else in the context (the answer hint is dropped). */
  rest: string;
}

export interface OwnerCheckEvidence {
  verifiedIn: OwnerCheckVerifiedIn;
  reference: string | null;
  why: string | null;
  left: string | null;
}

/** The `- Key: value` lines of the `## Evidence` section `wait-owner` writes (master `ownerCheckEvidence`). */
export function evidenceOf(body: string): OwnerCheckEvidence | null {
  const fields = new Map<string, string>();
  for (const line of body.split('\n')) {
    const m = /^\s*[-*•]\s*([^:]+):\s*(.*)$/.exec(line);
    if (m) fields.set(m[1]!.trim().toLowerCase(), m[2]!.trim());
  }
  const where = fields.get('verified in');
  if (!where || !(OWNER_CHECK_VERIFIED_IN as readonly string[]).includes(where)) return null;
  return {
    verifiedIn: where as OwnerCheckVerifiedIn,
    reference: fields.get('reference') || null,
    why: fields.get('why not') || null,
    left: fields.get('left for the owner') || null,
  };
}

/** Whether the item says anything about earlier tests (the box above the steps). */
export function hasTested(parts: OwnerCheckParts): boolean {
  return parts.evidence !== null || parts.verified !== null || parts.cannot !== null;
}

const ULID = /\b[0-9A-HJKMNP-TV-Z]{26}\b/;

/** A reference split at its artifact ids: every id of a text that names an artifact, but not a run's ("run 01M…"). */
export function splitArtifactIds(text: string): (string | { artifact: string })[] {
  if (!/\bartifacts?\b/i.test(text)) return [text];
  const out: (string | { artifact: string })[] = [];
  let plain = '';
  for (const part of text.split(new RegExp(`(${ULID.source})`))) {
    if (ULID.test(part) && !/\brun[:\s]*$/i.test(plain)) {
      if (plain) out.push(plain);
      out.push({ artifact: part });
      plain = '';
    } else plain += part;
  }
  if (plain) out.push(plain);
  return out;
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
  let build: OwnerCheckParts['build'] = null;
  let evidence: OwnerCheckParts['evidence'] = null;
  let cannot: string | null = null;
  const rest: string[] = [];
  for (const s of sections) {
    const head = /^## (.+)\n?/.exec(s);
    const body = (head ? s.slice(head[0].length) : s).replace(HINT, '').trim();
    if (head && /^Steps for the owner/i.test(head[1]!)) steps = stepsOf(body);
    else if (head && /^How to get this build/i.test(head[1]!)) build = buildOf(body);
    else if (head && /^Why a run could not do it/i.test(head[1]!)) cannot = body || null;
    else if (head && /^Evidence$/i.test(head[1]!.trim()) && evidenceOf(body)) evidence = evidenceOf(body);
    else if (head && /^Already verified by /i.test(head[1]!)) {
      verified = { by: head[1]!.replace(/^Already verified by /i, '').trim(), text: body };
    } else if (body) rest.push(head ? `${head[0].trim()}\n${body}` : body);
  }
  return { steps, verified, build, evidence, cannot, rest: rest.join('\n\n') };
}

/** The build section's text and its fenced commands (the first ``` block), if any. */
export function buildOf(body: string): NonNullable<OwnerCheckParts['build']> {
  const m = /```[a-z]*\n([\s\S]*?)\n```/.exec(body);
  if (!m) return { text: body.trim(), commands: null };
  return { text: (body.slice(0, m.index) + body.slice(m.index + m[0].length)).trim(), commands: m[1]!.trim() };
}

/** Owner check text (build, steps, verified, rest): `inline code` as mono code without backticks (VM-315), task keys as
 * links in the plain parts. */
export function BuildText({ text }: { text: string }) {
  return splitInlineCode(text).map((p, i) =>
    typeof p === 'string' ? (
      <TaskKeyText key={i} text={p} />
    ) : (
      <code key={i} className="rounded-sm bg-s2 px-1 font-mono text-[0.92em] [overflow-wrap:anywhere]">
        {p.code}
      </code>
    ),
  );
}

/** Blocks of a build text: runs of `- ` / `* ` lines become a bullet list (VM-637), other lines stay paragraphs. */
export function buildBlocks(text: string): ({ kind: 'text'; text: string } | { kind: 'list'; items: string[] })[] {
  const out: ({ kind: 'text'; text: string } | { kind: 'list'; items: string[] })[] = [];
  for (const line of text.split('\n')) {
    const item = /^\s*[-*•]\s+(.*)$/.exec(line);
    const last = out[out.length - 1];
    if (item) {
      if (last?.kind === 'list') last.items.push(item[1]!.trim());
      else out.push({ kind: 'list', items: [item[1]!.trim()] });
    } else if (last?.kind === 'text') last.text = `${last.text}\n${line}`;
    else out.push({ kind: 'text', text: line });
  }
  return out
    .map((b) => (b.kind === 'text' ? { ...b, text: b.text.trim() } : b))
    .filter((b) => b.kind === 'list' || b.text);
}

/** The build section with its commands and a Copy button (task VM-276). */
function BuildBlock({ build }: { build: NonNullable<OwnerCheckParts['build']> }) {
  const [copied, copy] = useCopied();
  return (
    <div data-testid="owner-check-build" className="flex min-w-0 flex-col gap-2 rounded-md border border-bd px-3 py-2">
      <p className="text-[12px] font-semibold text-tx2">How to get this build</p>
      {buildBlocks(build.text).map((b, i) =>
        b.kind === 'list' ? (
          <ul
            key={i}
            className="flex list-disc flex-col gap-0.5 pl-5 text-[13px] leading-[1.45] [overflow-wrap:anywhere]"
          >
            {b.items.map((item, j) => (
              <li key={j}>
                <BuildText text={item} />
              </li>
            ))}
          </ul>
        ) : (
          <p key={i} className="text-[13px] leading-[1.45] break-words whitespace-pre-wrap [overflow-wrap:anywhere]">
            <BuildText text={b.text} />
          </p>
        ),
      )}
      {build.commands ? (
        <div className="relative min-w-0">
          <pre className="overflow-x-auto rounded-md bg-s2 p-2.5 pr-16 font-mono text-[12px] leading-[1.5] text-tx">
            {build.commands}
          </pre>
          <button
            type="button"
            onClick={() => copy(build.commands!)}
            className="absolute top-1.5 right-1.5 inline-flex h-7 items-center gap-1 rounded-md border border-bd bg-s1 px-2 text-[11px] text-tx2 hover:bg-s3 max-md:h-9"
          >
            {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      ) : null}
    </div>
  );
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

/** An artifact by its name, opening its content; the id while it is unknown (or deleted). */
function ArtifactLink({ id }: { id: string }) {
  const q = useQuery({
    queryKey: ['artifacts', 'one', id],
    queryFn: () => api.ops.getArtifact({ params: { id } }) as Promise<Artifact>,
    staleTime: Infinity,
    retry: false,
  });
  if (!q.data) return <>{id}</>;
  const { name, size, mime } = q.data;
  if (RASTER_IMAGE.test(mime)) {
    return (
      <button
        type="button"
        onClick={(e) => openPictures([{ src: contentUrl(id), name, size }], 0, e.currentTarget)}
        className="text-start text-blue hover:underline"
        title={id}
      >
        {name}
      </button>
    );
  }
  return (
    <a href={contentUrl(id)} target="_blank" rel="noreferrer" className="text-blue hover:underline" title={id}>
      {name}
    </a>
  );
}

function TestedLine({ label, children }: { label: string; children: ReactNode }) {
  return (
    <p className="break-words whitespace-pre-wrap [overflow-wrap:anywhere]">
      <span className="font-semibold text-tx">{label}</span> {children}
    </p>
  );
}

/**
 * The one box above the steps (task VM-1662, VM-2813): what was tested and where, what is left for the owner, and the
 * evidence. Yellow when nothing could be tested.
 */
export function TestedBox({ parts }: { parts: OwnerCheckParts }) {
  const { evidence, verified } = parts;
  const none = evidence?.verifiedIn === 'none';
  const by = verified?.by.startsWith('controller') ? 'the controller' : 'the run';
  const where = evidence && !none ? `in ${OWNER_CHECK_VERIFIED_IN_LABELS[evidence.verifiedIn]}` : null;
  return (
    <div
      className={`flex min-w-0 flex-col gap-1 rounded-md border px-3 py-2 text-[13px] leading-[1.45] text-tx2 ${none ? 'border-yellow/50' : 'border-bd'}`}
      role="group"
      aria-label="Run evidence"
    >
      {none ? (
        <TestedLine label="Not tested by the run:">
          <BuildText text={evidence.why ?? 'no reason given'} />
        </TestedLine>
      ) : null}
      {where || verified ? (
        <TestedLine label={`Tested by ${by}:`}>
          {where}
          {where && verified ? '. ' : null}
          {verified ? <BuildText text={verified.text} /> : null}
        </TestedLine>
      ) : null}
      {parts.cannot ? (
        <TestedLine label="Why a run could not do it:">
          <BuildText text={parts.cannot} />
        </TestedLine>
      ) : null}
      {evidence?.left ? (
        <TestedLine label="Left for you:">
          <BuildText text={evidence.left} />
        </TestedLine>
      ) : null}
      {evidence?.reference ? (
        <TestedLine label="Evidence:">
          {splitArtifactIds(evidence.reference).map((p, i) =>
            typeof p === 'string' ? <BuildText key={i} text={p} /> : <ArtifactLink key={i} id={p.artifact} />,
          )}
        </TestedLine>
      ) : null}
    </div>
  );
}

/** The steps as a checklist (read-only once the item is answered), and how to get the build. */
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
                    <BuildText text={step} />
                  </span>
                </label>
              </li>
            ))}
          </ol>
        </div>
      ) : null}
      {parts.build ? <BuildBlock build={parts.build} /> : null}
      {parts.rest ? (
        <div className="rounded-md bg-s2 p-3 text-[13px] leading-[1.45] break-words whitespace-pre-wrap">
          <BuildText text={parts.rest} />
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
