/**
 * Settings › Secrets › Export / Import (task VM-1481): the owner moves every vault secret to another master in one
 * file encrypted with a passphrase (`POST /secrets/export|import`). The file is downloaded straight from the answer and
 * read straight from the picked file; neither it nor the passphrase is kept in the page after the dialog closes.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { SECRETS_FILE_SUFFIX, SECRETS_PASSPHRASE_MIN, type SecretsFile, type SecretsImportResult } from '@vibem/shared';
import { Download, Upload } from 'lucide-react';
import { useRef, useState, type FormEvent } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { Button, Dialog } from '../controls.js';
import { ErrorLine } from '../../ui/kit.js';
import { INPUT } from '../../ui/fields.js';
import { ExpertOnly } from '../../ui/simple.js';

const field = INPUT;

/** `secrets-20261210-1630.vibem-secrets` */
export function secretsFileName(now: Date): string {
  const stamp = now.toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
  return `secrets-${stamp}${SECRETS_FILE_SUFFIX}`;
}

/** Why a passphrase pair cannot be used yet (null = fine). */
export function passphraseProblem(pass: string, again: string): string | null {
  if (pass.length < SECRETS_PASSPHRASE_MIN) return `At least ${SECRETS_PASSPHRASE_MIN} characters.`;
  if (again && again !== pass) return 'The two passphrases differ.';
  if (!again) return 'Type it again to confirm.';
  return null;
}

/** The two buttons of the vault strip; each opens its dialog. */
export function SecretsTransferButtons() {
  const [open, setOpen] = useState<'export' | 'import' | null>(null);
  return (
    <>
      <span className="flex flex-wrap gap-1.5">
        <Button onClick={() => setOpen('export')} label="Export secrets to an encrypted file">
          <Download size={13} aria-hidden="true" /> Export
        </Button>
        <Button onClick={() => setOpen('import')} label="Import secrets from an encrypted file">
          <Upload size={13} aria-hidden="true" /> Import
        </Button>
      </span>
      {open === 'export' ? <ExportSecretsDialog onClose={() => setOpen(null)} /> : null}
      {open === 'import' ? <ImportSecretsDialog onClose={() => setOpen(null)} /> : null}
    </>
  );
}

function ExportSecretsDialog({ onClose }: { onClose: () => void }) {
  const [pass, setPass] = useState('');
  const [again, setAgain] = useState('');
  const problem = passphraseProblem(pass, again);
  const exp = useMutation({
    mutationFn: () => api.ops.exportSecrets({ body: { passphrase: pass } }),
    onSuccess: (r) => {
      const url = URL.createObjectURL(new Blob([`${JSON.stringify(r.file)}\n`], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = secretsFileName(new Date());
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setPass('');
      setAgain('');
    },
  });
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (!problem && !exp.isPending) exp.mutate();
  };
  const done = exp.data;
  return (
    <Dialog
      title="Export secrets"
      onClose={onClose}
      actions={
        done ? (
          <Button kind="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button kind="primary" disabled={Boolean(problem) || exp.isPending} onClick={() => submit()}>
              {exp.isPending ? 'Encrypting…' : 'Export'}
            </Button>
          </>
        )
      }
    >
      {done ? (
        <div className="flex flex-col gap-2 text-[13px]">
          <p>
            {`Downloaded ${done.count} secret${done.count === 1 ? '' : 's'}, encrypted with your passphrase. `}
            Import the file on the new master (Settings › Secrets › Import
            <ExpertOnly>
              {' '}
              or <span className="font-mono">vibem secret import</span>
            </ExpertOnly>
            ), then delete it.
          </p>
          {done.skipped.length ? (
            <p className="text-[12px] text-tx3">
              {`Left out, the new master generates its own: ${done.skipped.join(', ')}.`}
            </p>
          ) : null}
          {done.unreadable.length ? (
            <p className="text-[12px] text-yellow [overflow-wrap:anywhere]">
              {`Left out, not decryptable with this master key: ${done.unreadable.join(', ')}.`}
            </p>
          ) : null}
        </div>
      ) : (
        <form className="flex flex-col gap-3" onSubmit={submit}>
          <p className="text-[13px] text-tx2">
            Every secret of the vault — values and project scopes — goes into one file encrypted with this passphrase.
            Without it the file shows nothing. Keep the passphrase apart from the file; never attach the file to a task
            or paste it into a chat.
          </p>
          <label className="flex flex-col gap-1">
            <span className="text-[12px] text-tx3">Passphrase</span>
            <input
              aria-label="Passphrase"
              type="password"
              value={pass}
              autoFocus
              onChange={(e) => setPass(e.target.value)}
              className={field}
              autoComplete="new-password"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[12px] text-tx3">Passphrase again</span>
            <input
              aria-label="Passphrase again"
              type="password"
              value={again}
              onChange={(e) => setAgain(e.target.value)}
              className={field}
              autoComplete="new-password"
            />
            <span className={`text-[12px] ${pass && again && problem ? 'text-red' : 'text-tx3'}`}>
              {problem ?? 'Ready.'}
            </span>
          </label>
          {exp.error ? <ErrorLine className="text-[12px]">{errorMessage(exp.error)}</ErrorLine> : null}
          <button type="submit" hidden />
        </form>
      )}
    </Dialog>
  );
}

const ACTION_LABEL = { create: 'create', replace: 'replace', skip: 'skip' } as const;

function ImportSecretsDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ name: string; data: SecretsFile } | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [pass, setPass] = useState('');
  const [replace, setReplace] = useState(false);
  const [plan, setPlan] = useState<SecretsImportResult | null>(null);
  const run = useMutation({
    mutationFn: (dry: boolean) =>
      api.ops.importSecrets({
        body: {
          file: file!.data,
          passphrase: pass,
          ...(dry ? { dry_run: true } : {}),
          ...(replace ? { replace } : {}),
        },
      }),
    onSuccess: (r) => {
      setPlan(r);
      if (!r.dry_run) {
        setPass('');
        void qc.invalidateQueries({ queryKey: ['secrets'] });
      }
    },
  });
  const pick = async (f: File | undefined) => {
    setPlan(null);
    setFileError(null);
    if (!f) return;
    try {
      const data = JSON.parse(await f.text()) as SecretsFile;
      if (data?.format !== 'vibem-secrets') throw new Error('not a VibeMachine secrets file');
      setFile({ name: f.name, data });
    } catch (err) {
      setFile(null);
      setFileError(`${f.name}: ${(err as Error).message}`);
    }
  };
  const ready = Boolean(file) && pass.length > 0 && !run.isPending;
  const applied = plan && !plan.dry_run;
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (ready) run.mutate(true);
  };
  return (
    <Dialog
      title="Import secrets"
      size="wide"
      onClose={onClose}
      actions={
        applied ? (
          <Button kind="primary" onClick={onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button disabled={!ready} onClick={() => submit()}>
              Preview
            </Button>
            <Button
              kind="primary"
              disabled={!ready || !plan || plan.created + plan.replaced === 0}
              onClick={() => run.mutate(false)}
            >
              {plan ? `Import ${plan.created + plan.replaced}` : 'Import'}
            </Button>
          </>
        )
      }
    >
      <form className="flex flex-col gap-3" onSubmit={submit}>
        {applied ? null : (
          <>
            <p className="text-[13px] text-tx2">
              A file of Settings › Secrets › Export
              <ExpertOnly>
                {' '}
                (or <span className="font-mono">vibem secret export</span>)
              </ExpertOnly>{' '}
              from another master. Import the projects first: secrets find their projects by slug. Preview shows the
              plan before anything is written.
            </p>
            <span className="flex min-w-0 flex-wrap items-center gap-2">
              <input
                ref={fileRef}
                type="file"
                accept={`${SECRETS_FILE_SUFFIX},application/json`}
                className="hidden"
                aria-label="Secrets file"
                onChange={(e) => {
                  void pick(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />
              <Button onClick={() => fileRef.current?.click()}>
                <Upload size={13} aria-hidden="true" /> Choose file
              </Button>
              <span className="min-w-0 truncate font-mono text-[12px] text-tx2" title={file?.name}>
                {file?.name ?? 'no file chosen'}
              </span>
            </span>
            {fileError ? <ErrorLine className="text-[12px] [overflow-wrap:anywhere]">{fileError}</ErrorLine> : null}
            <label className="flex flex-col gap-1">
              <span className="text-[12px] text-tx3">Passphrase</span>
              <input
                aria-label="Passphrase"
                type="password"
                value={pass}
                onChange={(e) => {
                  setPass(e.target.value);
                  setPlan(null);
                }}
                className={field}
                autoComplete="off"
              />
            </label>
            <label className="flex items-center gap-2 text-[13px] max-md:min-h-11">
              <input
                type="checkbox"
                checked={replace}
                onChange={(e) => {
                  setReplace(e.target.checked);
                  setPlan(null);
                }}
              />
              Replace secrets that exist on this master (otherwise they are skipped)
            </label>
          </>
        )}
        {run.error ? <ErrorLine className="text-[12px]">{errorMessage(run.error)}</ErrorLine> : null}
        {plan ? <ImportPlan plan={plan} /> : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

export function ImportPlan({ plan }: { plan: SecretsImportResult }) {
  const counts = `${plan.created} ${plan.dry_run ? 'to create' : 'created'}, ${plan.replaced} ${
    plan.dry_run ? 'to replace' : 'replaced'
  }, ${plan.skipped} ${plan.dry_run ? 'to skip' : 'skipped'}`;
  return (
    <div className="flex flex-col gap-2">
      <p className="text-[13px] font-[600]">{plan.dry_run ? `Plan: ${counts}` : `Imported: ${counts}`}</p>
      {plan.items.length ? (
        <ul className="max-h-[40vh] divide-y divide-bd overflow-y-auto rounded-md border border-bd text-[12px]">
          {plan.items.map((i) => (
            <li key={i.name} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 py-1.5">
              <span className={`w-14 shrink-0 ${i.action === 'skip' ? 'text-tx3' : 'text-tx2'}`}>
                {ACTION_LABEL[i.action]}
              </span>
              <span className="min-w-0 font-mono [overflow-wrap:anywhere]">{i.name}</span>
              <span className="text-tx3">
                {i.reason === 'exists'
                  ? 'exists here'
                  : i.reason === 'system'
                    ? 'generated by the master'
                    : i.reason === 'missing_project'
                      ? 'SSH deploy key; import its project first'
                      : i.projects.length
                        ? i.projects.join(', ')
                        : 'by name only'}
              </span>
              {i.missing_projects.length ? (
                <span className="text-yellow [overflow-wrap:anywhere]">
                  {`missing project${i.missing_projects.length === 1 ? '' : 's'}: ${i.missing_projects.join(', ')}`}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[12px] text-tx3">The file holds no secrets.</p>
      )}
    </div>
  );
}
