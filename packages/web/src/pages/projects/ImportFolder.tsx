/**
 * Projects › New › Import a folder (VM-2834, SPEC §17.34): choose or drop a `.zip` or `.tar.gz`, or on a desktop the
 * folder itself; the master checks it at once (a dry run) and the dialog shows what is taken and what is left out and
 * why; then a name, Import, and the new workshop opens. The archive goes up twice, for the check and for the import:
 * the master keeps nothing in between. An upload shows its progress and can be cancelled until the last byte is sent.
 */
import { useQueryClient } from '@tanstack/react-query';
import { TEXT_LIMITS, type FolderImportResult } from '@vibem/shared';
import { IMPORT_MAX_FILE_MB, IMPORT_MAX_FILE_MB_LIMIT } from '@vibem/shared/light';
import { useEffect, useRef, useState, type DragEvent } from 'react';
import { useNavigate } from 'react-router';
import { useMe } from '../../auth/AuthGate.js';
import { formatSize } from '../../ui/attachmentsModel.js';
import { plural } from '../../ui/format.js';
import { ErrorLine } from '../../ui/kit.js';
import { PROJECTS_KEY } from '../../ui/projects.js';
import { ExpertOnly } from '../../ui/simple.js';
import { Button, Dialog, INPUT } from '../controls.js';
import {
  archiveProblem,
  archiveTitle,
  dropped,
  packFolder,
  pickedFolder,
  sendFolder,
  type FolderFile,
} from './folderUpload.js';
import { INPUT_FIT } from '../../ui/fields.js';

export type FolderStep = 'pack' | 'check' | 'import';
export interface FolderWork {
  step: FolderStep;
  /** Uploaded share (0…1); at 1 the master works on it. */
  sent: number;
}

const nameOf = (plan: FolderImportResult, source: string) => plan.name ?? archiveTitle(source);

/** What the master found: the files it takes, and each one it leaves out with the reason. */
export function FolderPreview({ plan }: { plan: FolderImportResult }) {
  return (
    <div className="flex flex-col gap-2" data-testid="folder-preview">
      {plan.files === 0 ? (
        <p className="text-yellow">Nothing to import: every file is left out.</p>
      ) : (
        <p>
          <b className="font-semibold text-tx">
            {plural(plan.files, 'file')}, {formatSize(plan.bytes)}
          </b>{' '}
          will be imported.
        </p>
      )}
      {plan.skipped_count > 0 ? (
        <>
          <p>{plan.skipped_count} left out:</p>
          <ul
            aria-label="Left out"
            tabIndex={0}
            className="max-h-52 divide-y divide-bd overflow-y-auto rounded-md border border-bd text-[12px]"
          >
            {plan.skipped.map((s) => (
              <li key={s.path} className="flex flex-wrap justify-between gap-x-3 px-3 py-1.5">
                <span className="min-w-0 font-mono text-tx [overflow-wrap:anywhere]">{s.path}</span>
                <span className="text-tx3">{s.reason}</span>
              </li>
            ))}
            {plan.skipped_count > plan.skipped.length ? (
              <li className="px-3 py-1.5 text-tx3">and {plan.skipped_count - plan.skipped.length} more</li>
            ) : null}
          </ul>
        </>
      ) : null}
    </div>
  );
}

const WORKING: Record<FolderStep, string> = {
  pack: 'Packing the folder…',
  check: 'Checking the files…',
  import: 'Creating the workshop…',
};

export function FolderProgress({ work, onCancel }: { work: FolderWork; onCancel: () => void }) {
  const uploading = work.step !== 'pack' && work.sent < 1;
  const percent = Math.floor(work.sent * 100);
  return (
    <div className="flex items-center gap-3" data-testid="folder-progress">
      <div className="min-w-0 flex-1">
        <p role="status">{uploading ? 'Uploading…' : WORKING[work.step]}</p>
        {uploading ? (
          <div className="mt-1 flex items-center gap-2">
            <span
              role="progressbar"
              aria-label="Upload"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              className="block h-1 flex-1 overflow-hidden rounded bg-s3"
            >
              <span className="block h-full bg-ac transition-[width]" style={{ width: `${percent}%` }} />
            </span>
            <span className="w-10 text-right text-[12px] tabular-nums">{percent} %</span>
          </div>
        ) : null}
      </div>
      {/* Once the master has the whole archive, nothing here can stop it. */}
      {uploading || work.step === 'pack' ? <Button onClick={onCancel}>Cancel upload</Button> : null}
    </div>
  );
}

export function ImportFolderDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const me = useMe().data;
  const refused = me && me.scope !== 'owner' ? 'Only the owner can import a folder.' : null;
  const archiveInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const [source, setSource] = useState<{ name: string; archive: Blob } | null>(null);
  const [plan, setPlan] = useState<FolderImportResult | null>(null);
  const [name, setName] = useState('');
  const [maxMb, setMaxMb] = useState(String(IMPORT_MAX_FILE_MB));
  const [work, setWork] = useState<FolderWork | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const running = useRef<AbortController | null>(null);
  // Closing stops what is still being sent; an import the master already has goes on and shows up in the list.
  useEffect(() => () => running.current?.abort(), []);

  const mb = Number(maxMb);
  const mbProblem =
    maxMb.trim() === '' || !(mb > 0) || mb > IMPORT_MAX_FILE_MB_LIMIT
      ? `Give a number above 0, at most ${IMPORT_MAX_FILE_MB_LIMIT}.`
      : null;

  /** Runs one piece of work at a time; a cancelled one leaves no message. */
  const run = async (fn: (signal: AbortSignal) => Promise<void>) => {
    running.current?.abort();
    const mine = new AbortController();
    running.current = mine;
    setError(null);
    try {
      await fn(mine.signal);
    } catch (err) {
      if (!mine.signal.aborted) setError((err as Error).message);
    } finally {
      if (running.current === mine) {
        running.current = null;
        setWork(null);
      }
    }
  };
  const send = (step: 'check' | 'import', archive: Blob, signal: AbortSignal) => {
    setWork({ step, sent: 0 });
    return sendFolder(
      archive,
      { max_file_mb: mb, ...(step === 'check' ? { dry_run: true } : { name: name.trim() }) },
      { signal, onProgress: (sent) => !signal.aborted && setWork({ step, sent }) },
    );
  };
  const check = async (from: { name: string; archive: Blob }, signal: AbortSignal) => {
    const found = await send('check', from.archive, signal);
    if (signal.aborted) return;
    setPlan(found);
    setName((typed) => typed || nameOf(found, from.name));
  };
  const take = (label: string, archive: (signal: AbortSignal) => Promise<Blob>) => {
    setSource(null);
    setPlan(null);
    setName('');
    void run(async (signal) => {
      const next = { name: label, archive: await archive(signal) };
      signal.throwIfAborted();
      setSource(next);
      if (!mbProblem) await check(next, signal);
    });
  };
  const takeArchive = (file: File) =>
    take(file.name, async () => {
      const problem = archiveProblem(file);
      if (problem) throw new Error(problem);
      return file;
    });
  const takeFolder = (label: string, files: () => Promise<FolderFile[]>) =>
    take(label, async (signal) => {
      setWork({ step: 'pack', sent: 0 });
      return packFolder(await files(), signal);
    });
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    if (refused || work) return;
    const got = dropped(e.dataTransfer);
    if ('file' in got) takeArchive(got.file);
    else if ('files' in got) takeFolder(got.name, got.files);
    else setError(got.problem);
  };
  const doImport = () =>
    void run(async (signal) => {
      const done = await send('import', source!.archive, signal);
      void qc.invalidateQueries({ queryKey: PROJECTS_KEY });
      if (signal.aborted || !done.project) return;
      onClose();
      void navigate(`/projects/${encodeURIComponent(done.project.slug)}`);
    });

  const blocked = refused !== null || work !== null;
  return (
    <Dialog
      title="Import a folder"
      size="wide"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          {source && !plan && !work ? (
            <Button
              kind="primary"
              disabled={blocked || mbProblem !== null}
              onClick={() => void run((signal) => check(source, signal))}
            >
              Check again
            </Button>
          ) : (
            <Button
              kind="primary"
              title={refused ?? undefined}
              disabled={blocked || !plan || plan.files === 0 || !name.trim()}
              onClick={doImport}
            >
              {work?.step === 'import' ? 'Importing…' : 'Import'}
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p>
          The folder becomes a new workshop. Passwords, keys and very large files are left out, and so is what its
          .gitignore names; you see the list before anything is created.
        </p>
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={onDrop}
          data-testid="folder-drop"
          className={`flex flex-wrap items-center gap-2 rounded-md border border-dashed px-3 py-3 ${over ? 'border-ac bg-s2' : 'border-bd'}`}
        >
          <input
            ref={archiveInput}
            type="file"
            hidden
            aria-label="Archive file"
            accept=".zip,.tgz,.gz,application/zip,application/gzip"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) takeArchive(file);
              e.target.value = '';
            }}
          />
          <input
            ref={folderInput}
            type="file"
            hidden
            aria-label="Folder"
            {...{ webkitdirectory: '' }}
            onChange={(e) => {
              const files = pickedFolder(e.target.files ?? []);
              takeFolder(files[0]?.path.split('/')[0] ?? 'Folder', () => Promise.resolve(files));
              e.target.value = '';
            }}
          />
          <Button disabled={blocked} onClick={() => archiveInput.current?.click()}>
            Choose a .zip or .tar.gz
          </Button>
          {/* A phone has no folders to pick. */}
          <span className="contents max-md:hidden">
            <Button disabled={blocked} onClick={() => folderInput.current?.click()}>
              Choose a folder
            </Button>
            <span className="text-[12px] text-tx3">or drop one here</span>
          </span>
          {source ? (
            <span className="min-w-0 basis-full text-[12px] [overflow-wrap:anywhere]">
              <span className="font-mono text-tx">{source.name}</span> · {formatSize(source.archive.size)}
            </span>
          ) : null}
        </div>
        <ExpertOnly>
          <label className="flex flex-wrap items-center gap-2 text-[12px]">
            Leave out files larger than
            <input
              type="number"
              min={1}
              max={IMPORT_MAX_FILE_MB_LIMIT}
              value={maxMb}
              disabled={blocked}
              data-discard-ok
              onChange={(e) => {
                setMaxMb(e.target.value);
                setPlan(null);
              }}
              className={`${INPUT_FIT} w-20`}
            />
            MB
            {mbProblem ? <span className="text-red">{mbProblem}</span> : null}
          </label>
        </ExpertOnly>
        {refused ? <p className="text-[12px] text-tx3">{refused}</p> : null}
        {work ? <FolderProgress work={work} onCancel={() => running.current?.abort()} /> : null}
        {error ? <ErrorLine className="[overflow-wrap:anywhere]">{error}</ErrorLine> : null}
        {plan ? (
          <>
            <FolderPreview plan={plan} />
            <label className="flex flex-col gap-1 text-[12px]">
              Name
              <input
                className={INPUT}
                value={name}
                maxLength={TEXT_LIMITS.name}
                disabled={blocked}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
          </>
        ) : null}
      </div>
    </Dialog>
  );
}
