/**
 * Settings › Updates & backups › Move to another master (task VM-2823, API VM-1543, SPEC §17.16.1): the three files of
 * a move in the order a new master needs them — projects, secrets (they find their projects by slug), settings — with
 * links to the first two, and the settings here: Export downloads one file (secret names, never values), Import picks
 * such a file, shows the dry run and changes nothing before the confirmation. A missing secret is added from the plan,
 * which is then made again. Expert mode; `?import=settings` (the setup wizard's link) opens the import in both modes.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { SettingsArchive, SettingsImportItem, SettingsImportResult } from '@vibem/shared';
import {
  SETTINGS_ARCHIVE_FORMAT,
  SETTINGS_ARCHIVE_MAX_BYTES,
  SETTINGS_ARCHIVE_VERSION,
  SETTINGS_CONFIG_REFUSED,
} from '@vibem/shared/light';
import { Download, Plus, Upload } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { readSecrets } from '../../lib/secrets.js';
import { formatSize } from '../../ui/attachmentsModel.js';
import { fullTime, plural } from '../../ui/format.js';
import { Card, CardHeader, ErrorLine } from '../../ui/kit.js';
import { useLiveSearchParams } from '../../ui/searchParams.js';
import { useKitMode } from '../../ui/simple.js';
import { Button, Dialog } from '../controls.js';
import { download, readJsonFile } from '../projects/ProjectArchive.js';
import { IMPORT_PARAM } from './importSettingsLink.js';
import { SecretDialog } from './VaultSettings.js';
import { SECRETS_KEY } from './queryKeys.js';

/** The download's name, as the CLI and the API name it. */
export const SETTINGS_FILE_NAME = 'vibemachine.vibem-settings.json';

const ENTITY_LABELS: Record<string, [one: string, many: string]> = {
  integrations: ['integration', 'integrations'],
  prompts: ['prompt', 'prompts'],
  skills: ['skill', 'skills'],
  mcp_servers: ['MCP server', 'MCP servers'],
  automations: ['automation', 'automations'],
  schedules: ['schedule', 'schedules'],
  pipelines: ['pipeline', 'pipelines'],
  nodes: ['node', 'nodes'],
};
const entityLabel = (entity: string, n = 1) => ENTITY_LABELS[entity]?.[n === 1 ? 0 : 1] ?? entity.replace(/_/g, ' ');

/** `3 integrations, 1 prompt` (what the file holds, zero counts left out). */
export function settingsCounts(counts: Record<string, number>): string {
  return Object.entries(counts)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${n} ${entityLabel(k, n)}`)
    .join(', ');
}

/** The settings archive in a file's bytes; throws with the reason (and where the file belongs) when it is not one. */
export async function readSettingsFile(bytes: Uint8Array): Promise<SettingsArchive> {
  let parsed: unknown;
  try {
    parsed = await readJsonFile(bytes);
  } catch {
    throw new Error('This is not a settings file: it holds no readable JSON. Choose the file Export settings made.');
  }
  const a = (parsed ?? {}) as { format?: unknown; format_version?: unknown };
  if (a.format === 'vibem-project-archive') {
    throw new Error('This is a project archive, not a settings file. Import it in Projects › New › Import an archive.');
  }
  if (a.format === 'vibem-secrets') {
    throw new Error('This is a secrets file, not a settings file. Import it in Settings › Secrets › Import.');
  }
  if (a.format !== SETTINGS_ARCHIVE_FORMAT) {
    throw new Error('This is not a settings file of VibeMachine. Choose the file Export settings made.');
  }
  if (typeof a.format_version === 'number' && a.format_version > SETTINGS_ARCHIVE_VERSION) {
    throw new Error(
      `This file was made by a newer VibeMachine (format ${a.format_version}, this master reads up to ${SETTINGS_ARCHIVE_VERSION}). Update this master, then import it.`,
    );
  }
  const parts = parsed as Partial<SettingsArchive>;
  if (!parts.config || !parts.entities || !parts.source || !Array.isArray(parts.secrets)) {
    throw new Error('This settings file is incomplete: parts of it are missing. Export the settings again.');
  }
  return parsed as SettingsArchive;
}

/** How many things the import changes: config keys, created and updated items. */
export function changeCount(r: Pick<SettingsImportResult, 'config' | 'items'>): number {
  return r.config.length + r.items.filter((i) => i.action === 'created' || i.action === 'updated').length;
}

/** The card; `refused` = why this caller may not export or import (the buttons are off and it is shown). */
export function MoveMasterCard({ refused = null }: { refused?: string | null }) {
  const [params, setParams] = useLiveSearchParams();
  const linked = params.get(IMPORT_PARAM) === 'settings';
  const expert = useKitMode() !== 'simple';
  // Opened by link: the card stays in simple mode too, until the page is left.
  const [asked, setAsked] = useState(linked);
  const [importing, setImporting] = useState(linked);
  useEffect(() => {
    if (!linked) return;
    setAsked(true);
    setImporting(true);
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete(IMPORT_PARAM);
        return next;
      },
      { replace: true },
    );
  }, [linked, setParams]);
  const exp = useMutation({
    mutationFn: async () => {
      const archive = (await api.ops.exportSettings({})) as SettingsArchive;
      const text = JSON.stringify(archive, null, 2);
      download(SETTINGS_FILE_NAME, text);
      return { archive, size: new Blob([text]).size };
    },
  });
  if (!expert && !asked) return null;
  return (
    <>
      <MoveMasterView
        refused={refused}
        exporting={exp.isPending}
        exported={exp.data}
        error={exp.error}
        onExport={() => exp.mutate()}
        onImport={() => setImporting(true)}
      />
      {importing && !refused ? <ImportSettingsDialog onClose={() => setImporting(false)} /> : null}
    </>
  );
}

const LINK = 'text-blue hover:underline';
/** A link with a 44 px target on phones. */
const STEP_LINK = `${LINK} inline-flex items-center max-md:min-h-11`;

export interface MoveMasterViewProps {
  refused: string | null;
  exporting?: boolean;
  exported?: { archive: Pick<SettingsArchive, 'counts' | 'secrets'>; size: number } | undefined;
  error?: unknown;
  onExport: () => void;
  onImport: () => void;
}

/** The card in one of its states: ready, refused, exporting, exported, failed. */
export function MoveMasterView(p: MoveMasterViewProps) {
  const counts = p.exported ? settingsCounts(p.exported.archive.counts) : '';
  const names = p.exported?.archive.secrets.map((s) => s.name) ?? [];
  return (
    <Card>
      <CardHeader title="Move to another master" />
      <div className="flex min-w-0 flex-col gap-3 px-4 py-3 text-[13px] text-tx2" data-testid="move-master">
        <p className="max-w-[72ch]">
          Take this master along to a new machine, or set up a second one like it. Export these on the old master and
          import them on the new one, in this order:
        </p>
        <ol className="flex min-w-0 flex-col gap-3">
          <Step n={1} title="Projects" links={<StepLink to="/projects">Open projects</StepLink>}>
            One archive each. Export: Project settings › General. Import: Projects › New › Import an archive.
          </Step>
          <Step n={2} title="Secrets" links={<StepLink to="/settings/secrets">Open secrets</StepLink>}>
            One file, encrypted with a passphrase. They find their projects by name, so the projects come first.
          </Step>
          <Step
            n={3}
            title="Settings"
            links={
              <span className="flex flex-wrap gap-2">
                <Button disabled={p.refused !== null || p.exporting === true} onClick={p.onExport}>
                  <Download size={14} aria-hidden="true" /> {p.exporting ? 'Exporting…' : 'Export settings'}
                </Button>
                <Button disabled={p.refused !== null} onClick={p.onImport}>
                  <Upload size={14} aria-hidden="true" /> Import settings…
                </Button>
              </span>
            }
          >
            Configuration, integrations and AI accounts, global prompts, skills, MCP servers, automations, schedules,
            pipelines and node settings. Secret values are not in the file, only their names.
          </Step>
        </ol>
        {p.refused ? <p className="text-[12px] text-tx3">{p.refused}</p> : null}
        {p.error ? <ErrorLine className="[overflow-wrap:anywhere]">{errorMessage(p.error)}</ErrorLine> : null}
        {p.exported && !p.error ? (
          <p role="status" className="max-w-[72ch] [overflow-wrap:anywhere]">
            {`Downloaded ${SETTINGS_FILE_NAME} (${formatSize(p.exported.size)})${counts ? `: ${counts}` : ''}. Secret values are not in it.`}
            {names.length ? (
              <>
                {` The settings use ${plural(names.length, 'secret')}: `}
                <span className="font-mono text-[12px]">{names.join(', ')}</span>.
              </>
            ) : null}
          </p>
        ) : null}
      </div>
    </Card>
  );
}

function Step({ n, title, links, children }: { n: number; title: string; links: ReactNode; children: ReactNode }) {
  return (
    <li className="flex min-w-0 gap-2.5">
      <span className="w-4 shrink-0 font-mono text-tx3" aria-hidden="true">
        {n}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <h3 className="font-[650] text-tx">{title}</h3>
        <p className="max-w-[72ch]">{children}</p>
        <div>{links}</div>
      </div>
    </li>
  );
}

const StepLink = ({ to, children }: { to: string; children: ReactNode }) => (
  <Link to={to} className={STEP_LINK}>
    {children}
  </Link>
);

function ImportSettingsDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const [file, setFile] = useState<{ name: string; archive: SettingsArchive } | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  // The last picked file wins: a slower read of an earlier one is dropped.
  const pick = useRef(0);
  const run = useMutation({
    mutationFn: ({ archive, dry }: { archive: SettingsArchive; dry: boolean }) =>
      api.ops.importSettings({
        body: { archive, ...(dry ? { dry_run: true } : {}) },
      }) as Promise<SettingsImportResult>,
    // The settings reach every page: config, integrations, prompts, nodes, …
    onSuccess: (r) => (r.dry_run ? undefined : void qc.invalidateQueries()),
  });
  const secrets = useQuery({
    queryKey: SECRETS_KEY,
    queryFn: readSecrets,
    enabled: adding !== null,
  });
  const choose = async (f: File) => {
    const mine = ++pick.current;
    setFile(null);
    setFileError(null);
    run.reset();
    try {
      if (f.size > SETTINGS_ARCHIVE_MAX_BYTES) {
        throw new Error(
          `This file is too large for a settings file (${formatSize(f.size)}, at most ${formatSize(SETTINGS_ARCHIVE_MAX_BYTES)}).`,
        );
      }
      const archive = await readSettingsFile(new Uint8Array(await f.arrayBuffer()));
      if (pick.current !== mine) return;
      setFile({ name: f.name, archive });
      run.mutate({ archive, dry: true });
    } catch (err) {
      if (pick.current === mine) setFileError(errorMessage(err));
    }
  };
  const again = (dry: boolean) => file && run.mutate({ archive: file.archive, dry });
  return (
    <>
      <ImportSettingsView
        file={file}
        fileError={fileError}
        result={run.data}
        error={run.error}
        busy={run.isPending ? (run.variables.dry ? 'checking' : 'importing') : null}
        onFile={(f) => void choose(f)}
        onRetry={() => again(true)}
        onImport={() => again(false)}
        onAddSecret={setAdding}
        onClose={onClose}
      />
      {adding !== null && secrets.data ? (
        <SecretDialog
          project={undefined}
          existing={secrets.data}
          replacing={null}
          initialName={adding}
          onClose={() => {
            setAdding(null);
            // What needed the secret can be created now: the plan is made again.
            again(true);
          }}
        />
      ) : null}
    </>
  );
}

export interface ImportSettingsViewProps {
  file: { name: string; archive: Pick<SettingsArchive, 'exported_at' | 'source' | 'secrets'> } | null;
  fileError?: string | null;
  /** The dry run's plan, or what the import did. */
  result: SettingsImportResult | undefined;
  error?: unknown;
  busy?: 'checking' | 'importing' | null;
  onFile: (f: File) => void;
  onRetry: () => void;
  onImport: () => void;
  onAddSecret: (name: string) => void;
  onClose: () => void;
}

/** The import dialog in one of its states: no file, a refused file, checking, the plan, importing, done, failed. */
export function ImportSettingsView(p: ImportSettingsViewProps) {
  const input = useRef<HTMLInputElement>(null);
  const plan = p.result?.dry_run ? p.result : undefined;
  const done = p.result && !p.result.dry_run ? p.result : undefined;
  const changes = plan ? changeCount(plan) : 0;
  const source = p.file?.archive.source;
  return (
    <Dialog
      size="wide"
      anchor="top"
      title="Import settings"
      onClose={p.onClose}
      actions={
        done ? (
          <Button kind="primary" onClick={p.onClose}>
            Done
          </Button>
        ) : (
          <>
            <Button onClick={p.onClose}>{p.busy === 'importing' ? 'Close' : 'Cancel'}</Button>
            {p.error && p.file ? <Button onClick={p.onRetry}>Check again</Button> : null}
            <Button kind="primary" disabled={!plan || changes === 0 || Boolean(p.busy)} onClick={p.onImport}>
              {p.busy === 'importing' ? 'Importing…' : changes ? `Import ${plural(changes, 'change')}` : 'Import'}
            </Button>
          </>
        )
      }
    >
      <div className="flex min-w-0 flex-col gap-3">
        {done ? null : (
          <>
            <p className="max-w-[72ch]">
              Choose the file Export settings made on the other master. You see what it would change first; nothing
              changes before you press Import. Configuration and global prompts take the file&apos;s values; other items
              this master already has stay as they are.
            </p>
            <p className="max-w-[72ch] text-[12px] text-tx3">
              Import the{' '}
              <Link to="/projects" className={LINK}>
                projects
              </Link>{' '}
              first, then the{' '}
              <Link to="/settings/secrets" className={LINK}>
                secrets
              </Link>
              , then the settings.
            </p>
            <span className="flex min-w-0 flex-wrap items-center gap-2">
              <input
                ref={input}
                type="file"
                accept=".json,.gz,application/json,application/gzip"
                className="hidden"
                aria-label="Settings file"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) p.onFile(f);
                }}
              />
              <Button disabled={p.busy === 'importing'} onClick={() => input.current?.click()}>
                <Upload size={13} aria-hidden="true" /> Choose file
              </Button>
              <span className="min-w-0 font-mono text-[12px] [overflow-wrap:anywhere]">
                {p.file?.name ?? 'no file chosen'}
              </span>
            </span>
          </>
        )}
        {p.fileError ? <ErrorLine className="[overflow-wrap:anywhere]">{p.fileError}</ErrorLine> : null}
        {p.file && source && !done ? (
          <p className="text-[12px] text-tx3">
            {`Exported ${fullTime(p.file.archive.exported_at)} from VibeMachine ${source.version}`}
          </p>
        ) : null}
        {p.error ? <ErrorLine className="[overflow-wrap:anywhere]">{errorMessage(p.error)}</ErrorLine> : null}
        {p.busy === 'checking' ? (
          <p role="status" className="text-tx3">
            Checking what would change…
          </p>
        ) : null}
        {p.result && p.busy !== 'checking' ? (
          <Plan result={p.result} uses={p.file?.archive.secrets ?? []} onAddSecret={p.onAddSecret} busy={p.busy} />
        ) : null}
      </div>
    </Dialog>
  );
}

/** What a dry run plans, or an import did: config keys, items by action, missing secrets, notes. */
function Plan({
  result: r,
  uses,
  busy,
  onAddSecret,
}: {
  result: SettingsImportResult;
  uses: SettingsArchive['secrets'];
  busy: ImportSettingsViewProps['busy'];
  onAddSecret: (name: string) => void;
}) {
  const of = (...actions: SettingsImportItem['action'][]) => r.items.filter((i) => actions.includes(i.action));
  const changes = changeCount(r);
  const kept = of('exists', 'unchanged');
  // The missing secrets have a list of their own with where each is used.
  const refused = r.notes.filter((n) => n.startsWith(SETTINGS_CONFIG_REFUSED));
  const notes = r.notes.filter((n) => !refused.includes(n) && !n.startsWith('secrets not on this master:'));
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="settings-plan">
      <p role="status" className="text-[14px] font-[650] text-tx">
        {r.dry_run
          ? changes
            ? `The import makes ${plural(changes, 'change')}.`
            : 'Nothing changes: this master has all of these settings that it can take now.'
          : `Settings imported: ${plural(changes, 'change')}.`}
      </p>
      {refused.map((n) => (
        <ErrorLine key={n} className="[overflow-wrap:anywhere]">
          {errorMessage(n)}
        </ErrorLine>
      ))}
      {r.missing_secrets.length ? (
        <section aria-label="Missing secrets" className="rounded-md border-l-[3px] border-yellow bg-s2 px-3 py-2">
          <h3 className="font-[650] text-tx">Missing secrets</h3>
          <p className="text-[12px]">
            The settings use these, and this master does not have them. Import the secrets file, or add each one here.
          </p>
          <ul className="mt-1 flex flex-col">
            {r.missing_secrets.map((name) => {
              const where = uses.find((u) => u.name === name)?.where ?? [];
              return (
                <li key={name} className="flex min-w-0 items-center gap-3 py-1">
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="font-mono text-[12px] text-tx [overflow-wrap:anywhere]">{name}</span>
                    {where.length ? (
                      <span className="text-[12px] [overflow-wrap:anywhere]">{`used by ${where.join(', ')}`}</span>
                    ) : null}
                  </span>
                  <Button label={`Add ${name}`} disabled={Boolean(busy)} onClick={() => onAddSecret(name)}>
                    <Plus size={13} aria-hidden="true" /> Add
                  </Button>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      {r.config.length ? (
        <Section title="Configuration" count={r.config.length}>
          {r.config.map((c) => {
            // `path: before → after`
            const at = c.indexOf(': ');
            return (
              <li key={c} className="px-2.5 py-1.5 font-mono text-[12px] [overflow-wrap:anywhere]">
                <span className="text-tx">{at > 0 ? c.slice(0, at) : c}</span>
                {at > 0 ? <span className="block">{c.slice(at + 2)}</span> : null}
              </li>
            );
          })}
        </Section>
      ) : null}
      <Items title={r.dry_run ? 'To create' : 'Created'} items={of('created')} />
      <Items title={r.dry_run ? 'To update' : 'Updated'} items={of('updated')} />
      <Items title="Skipped" items={of('skipped')} />
      {kept.length ? (
        <details>
          <summary className="cursor-pointer select-none text-tx2 hover:text-tx max-md:py-3">
            {`${plural(kept.length, 'item')} already here, kept as ${kept.length === 1 ? 'it is' : 'they are'}`}
          </summary>
          <ul className="mt-1 divide-y divide-bd rounded-md border border-bd">
            {kept.map((i) => (
              <ItemRow key={`${i.entity}:${i.name}`} item={i} />
            ))}
          </ul>
        </details>
      ) : null}
      {notes.length ? (
        <ul className="list-disc pl-5 text-[12px] [overflow-wrap:anywhere]" aria-label="Notes">
          {notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function Section({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  return (
    <section aria-label={title} className="min-w-0">
      <h3 className="font-[650] text-tx">
        {title} <span className="font-mono text-[12px] font-normal text-tx3">{count}</span>
      </h3>
      <ul className="mt-1 divide-y divide-bd rounded-md border border-bd">{children}</ul>
    </section>
  );
}

function Items({ title, items }: { title: string; items: readonly SettingsImportItem[] }) {
  return items.length ? (
    <Section title={title} count={items.length}>
      {items.map((i) => (
        <ItemRow key={`${i.entity}:${i.name}`} item={i} />
      ))}
    </Section>
  ) : null;
}

function ItemRow({ item: i }: { item: SettingsImportItem }) {
  return (
    <li className="px-2.5 py-1.5">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
        <span className="min-w-0 font-mono text-[12px] text-tx [overflow-wrap:anywhere]">{i.name}</span>
        <span className="text-[12px] text-tx3">
          {entityLabel(i.entity)}
          {i.disabled ? ' · switched off' : ''}
        </span>
      </div>
      {i.reason ? <p className="text-[12px] [overflow-wrap:anywhere]">{i.reason}</p> : null}
    </li>
  );
}
