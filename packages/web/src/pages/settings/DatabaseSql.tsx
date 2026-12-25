/**
 * Settings › Diagnostics › Database › SQL… (task VM-2842), expert mode, owner only: one statement on the master's
 * database, its result as a table (cards on a phone) with a CSV download. It opens read-only every time. Writing needs
 * the switch, a dry run of exactly this statement that says how many rows change, and the owner's answer to a question;
 * the master takes a copy first and the result names it. A phone only reads. The master hides columns with secrets.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { DbSqlResult } from '@vibem/shared';
import { useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { csvName, CsvButton, type CsvCell } from '../../ui/csv.js';
import { plural } from '../../ui/format.js';
import { MONO_AREA } from '../../ui/fields.js';
import { ErrorLine } from '../../ui/kit.js';
import { PHONE_QUERY, useMediaQuery } from '../../ui/media.js';
import { Button, ConfirmDialog, Dialog, Toggle } from '../controls.js';
import { dbBytes } from './DatabaseCard.js';

const ROWS = 200;
const ROWS_MAX = 1000;

interface Call {
  statement: string;
  step: 'read' | 'dry-run' | 'write';
  limit?: number;
}
interface Ran extends Call {
  result: DbSqlResult;
}

const runSql = ({ statement, step, limit = ROWS }: Call) =>
  api.ops.runDbSql({
    body: { statement, read_only: step === 'read', dry_run: step === 'dry-run', limit },
  }) as Promise<DbSqlResult>;

const text = (v: unknown): string => (typeof v === 'object' ? JSON.stringify(v) : String(v));
const csvCell = (v: unknown): CsvCell => (v === null || typeof v === 'number' ? v : text(v));

export function SqlDialog({
  copyDir,
  onClose,
  initial,
}: {
  /** Where copies go; null = this master can take none, so nothing can be written. */
  copyDir: string | null;
  onClose: () => void;
  /** For tests: a state after some clicks. */
  initial?: { statement?: string; writing?: boolean; ran?: Ran; error?: unknown };
}) {
  const qc = useQueryClient();
  const phone = useMediaQuery(PHONE_QUERY);
  const [statement, setStatement] = useState(initial?.statement ?? '');
  const [writeOn, setWriteOn] = useState(initial?.writing ?? false);
  const [ran, setRan] = useState<Ran | null>(initial?.ran ?? null);
  const [confirming, setConfirming] = useState(false);
  const writing = writeOn && !phone && copyDir !== null;
  const run = useMutation({
    mutationFn: runSql,
    onSuccess: (result, call) => {
      setRan({ ...call, result });
      setConfirming(false);
      // Any page may show what was changed.
      if (call.step === 'write') void qc.invalidateQueries();
    },
    onError: (_, call) => {
      // A failed read leaves no older result under its error; after a failed write the dry run says nothing anymore.
      if (call.step !== 'write') setRan(null);
    },
  });
  const sql = statement.trim();
  const off = run.isPending || !sql;
  const start = () => {
    if (!off) run.mutate({ statement: sql, step: writing ? 'dry-run' : 'read' });
  };
  // The question covers the statement the dry run was of, not a text edited since.
  const ready = writing && ran?.step === 'dry-run' && !ran.result.read_only && ran.statement === sql ? ran : null;
  const error = run.error ?? initial?.error;
  return (
    <>
      <Dialog
        title="SQL on the master's database"
        size="wide"
        anchor="top"
        onClose={onClose}
        actions={
          <>
            <Button onClick={onClose}>Close</Button>
            <Button kind="primary" disabled={off} onClick={start}>
              {writing ? 'Dry run' : 'Run'}
            </Button>
          </>
        }
      >
        <div className="flex min-w-0 flex-col gap-3 text-[13px]">
          <label className="flex flex-col gap-1 text-[12px] text-tx2">
            One statement
            <textarea
              className={MONO_AREA}
              rows={4}
              maxLength={10_000}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              value={statement}
              placeholder="SELECT status, count(*) FROM tasks GROUP BY status"
              onChange={(e) => setStatement(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey)) return;
                e.preventDefault();
                start();
              }}
            />
          </label>
          {phone ? (
            <p className="text-[12px] text-tx3">Read only. Changing data needs a wider screen.</p>
          ) : (
            <div className="flex min-w-0 items-center gap-2">
              <Toggle
                on={writing}
                label="Allow changes"
                danger
                disabled={copyDir === null || run.isPending}
                onChange={setWriteOn}
              />
              <p className="min-w-0 text-[12px] text-tx2">
                <span className="font-[600] text-tx">Allow changes</span>{' '}
                {copyDir === null
                  ? 'This master cannot take a copy of its database, so nothing can be changed here.'
                  : writing
                    ? 'A dry run shows first how many rows change. Nothing is changed before you confirm.'
                    : 'Off: the statement can only read.'}
              </p>
            </div>
          )}
          {run.isPending ? (
            <p role="status" className="text-blue">
              {run.variables.step === 'write'
                ? 'Copying, then changing…'
                : run.variables.step === 'dry-run'
                  ? 'Trying it…'
                  : 'Reading…'}
            </p>
          ) : error && !confirming ? (
            <ErrorLine className="text-[12px]">{errorMessage(error)}</ErrorLine>
          ) : null}
          {ran && !run.isPending ? (
            ran.result.read_only ? (
              <Rows
                result={ran.result}
                phone={phone}
                onMore={
                  ran.result.truncated && (ran.limit ?? ROWS) < ROWS_MAX
                    ? () => run.mutate({ statement: ran.statement, step: 'read', limit: ROWS_MAX })
                    : null
                }
              />
            ) : ran.result.dry_run && !ready ? (
              <p className="text-[12px] text-tx3">The statement or the switch changed since the dry run.</p>
            ) : (
              <Effect
                result={ran.result}
                onApply={
                  ready
                    ? () => {
                        run.reset();
                        setConfirming(true);
                      }
                    : null
                }
              />
            )
          ) : null}
        </div>
      </Dialog>
      {confirming && ready ? (
        <SqlConfirm
          ran={ready}
          copyDir={copyDir}
          pending={run.isPending}
          error={run.error}
          onConfirm={() => run.mutate({ statement: ready.statement, step: 'write' })}
          onClose={() => setConfirming(false)}
        />
      ) : null}
    </>
  );
}

/** The question before a write: the statement, what the dry run counted, where the copy goes. */
export function SqlConfirm({
  ran,
  copyDir,
  pending,
  error,
  onConfirm,
  onClose,
}: {
  ran: Pick<Ran, 'statement' | 'result'>;
  copyDir: string | null;
  pending: boolean;
  error: unknown;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <ConfirmDialog
      title={`Change ${plural(ran.result.changes, 'row')}?`}
      action={pending ? 'Copying, then changing…' : 'Copy and change'}
      pending={pending}
      error={error}
      onConfirm={onConfirm}
      onClose={onClose}
    >
      <div className="flex min-w-0 flex-col gap-2">
        <pre className="max-h-40 overflow-y-auto rounded-md bg-s2 p-2 font-mono text-[12px] whitespace-pre-wrap [overflow-wrap:anywhere]">
          {ran.statement}
        </pre>
        <EffectDetails result={ran.result} />
        <p>
          {`A copy of the database is taken first${copyDir ? `, into ${copyDir}` : ''}. Without a copy nothing changes.`}
        </p>
      </div>
    </ConfirmDialog>
  );
}

function EffectDetails({ result: r }: { result: DbSqlResult }) {
  return (
    <>
      {r.removed?.length ? (
        <p>{`${r.dry_run ? 'Would be deleted' : 'Deleted'}: ${r.removed.map((t) => `${t.table} ${t.rows.toLocaleString('en-US')}`).join(', ')}`}</p>
      ) : null}
      {r.cleared?.length ? (
        <p>{`${r.dry_run ? 'References that would be cleared' : 'References cleared'} in: ${r.cleared.join(', ')}`}</p>
      ) : null}
    </>
  );
}

function Effect({ result: r, onApply }: { result: DbSqlResult; onApply: (() => void) | null }) {
  const rows = plural(r.changes, 'row');
  return (
    <div role="status" className="flex min-w-0 flex-col items-start gap-2 [overflow-wrap:anywhere]">
      <p className={r.dry_run ? 'text-tx' : 'text-green'}>
        {r.dry_run ? `Dry run: ${rows} would change. Nothing is changed yet.` : `${rows} changed.`}
      </p>
      <EffectDetails result={r} />
      {r.backup ? (
        <p>
          Copy taken first: <span className="font-mono text-[12px]">{r.backup.path}</span>
          {` (${dbBytes(r.backup.bytes)})`}
        </p>
      ) : null}
      {onApply ? (
        <Button kind="danger" onClick={onApply}>
          {`Change ${rows}…`}
        </Button>
      ) : null}
    </div>
  );
}

function Value({ v }: { v: unknown }) {
  if (v === null) return <span className="text-tx3 italic">NULL</span>;
  if (v === '') return <span className="text-tx3 italic">empty</span>;
  return <>{text(v)}</>;
}

function Rows({ result: r, phone, onMore }: { result: DbSqlResult; phone: boolean; onMore: (() => void) | null }) {
  const n = r.rows.length;
  return (
    <section aria-label="Result" className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <p role="status" className="min-w-0 flex-1 text-tx2">
          {r.truncated ? `First ${plural(n, 'row')}, there are more.` : n ? plural(n, 'row') : 'No rows.'}
        </p>
        {onMore ? <Button onClick={onMore}>{`Show up to ${ROWS_MAX.toLocaleString('en-US')}`}</Button> : null}
        {n ? (
          <CsvButton
            what="the result"
            name={csvName('vibemachine-sql', new Date().toISOString().slice(0, 10))}
            rows={() => [r.columns, ...r.rows.map((row) => row.map(csvCell))]}
          />
        ) : null}
      </div>
      {r.hidden?.length ? (
        <p className="text-[12px] text-tx3 [overflow-wrap:anywhere]">
          {`Hidden, because they hold or may hold secrets: ${r.hidden.join(', ')}`}
        </p>
      ) : null}
      {!n ? null : phone ? (
        <ul aria-label="Rows" className="flex min-w-0 flex-col gap-2">
          {r.rows.map((row, i) => (
            <li key={i} className="min-w-0 rounded-lg border border-bd p-3">
              <dl className="flex min-w-0 flex-col gap-1.5 text-[12px]">
                {r.columns.map((c, j) => (
                  <div key={j} className="min-w-0">
                    <dt className="text-tx3 [overflow-wrap:anywhere]">{c}</dt>
                    <dd className="max-h-40 overflow-y-auto font-mono whitespace-pre-wrap text-tx [overflow-wrap:anywhere]">
                      <Value v={row[j]} />
                    </dd>
                  </div>
                ))}
              </dl>
            </li>
          ))}
        </ul>
      ) : (
        <div className="max-h-[48vh] min-w-0 overflow-auto rounded-md border border-bd" tabIndex={0}>
          <table aria-label="Rows" className="w-full border-collapse text-[12px]">
            <thead>
              <tr>
                {r.columns.map((c, j) => (
                  <th
                    key={j}
                    scope="col"
                    className="sticky top-0 bg-s2 px-2 py-1.5 text-start font-medium whitespace-nowrap text-tx2"
                  >
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {r.rows.map((row, i) => (
                <tr key={i} className="border-t border-bd">
                  {row.map((v, j) => (
                    <td key={j} className="px-2 py-1 align-top font-mono text-tx">
                      <div className="max-h-24 w-max max-w-[360px] overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
                        <Value v={v} />
                      </div>
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
