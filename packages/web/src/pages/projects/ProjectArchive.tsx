/**
 * Project export and import in the web UI (task VM-773; API and CLI: VM-23, SPEC §17.16). Project settings › General
 * ends with an Export line whose dialog has the options (artifact manifest, finished runs with transcripts; downloads
 * `<slug>.vibem-project.json`; VM-2778); the Projects page's New menu opens Import: pick an archive (plain JSON or the CLI's
 * gzip-compressed `.json.gz`), optionally rename it or set its key prefix, check it (a dry run lists the repos, what is
 * missing on this master and what is adapted), then import and open the new project. VM-1487: the Export dialog picks
 * parts; Import can go into an existing project (config merged or replaced, the dry run lists the config changes).
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  PROJECT_ARCHIVE_PARTS,
  type GitProviderEntry,
  type Project,
  type ProjectArchive,
  type ProjectArchivePart,
  type ProjectImportResult,
} from '@vibem/shared';
import { useState, type ChangeEvent } from 'react';
import { useNavigate } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { formatSize } from '../../ui/attachmentsModel.js';
import { ActionRow, Pill } from '../../ui/kit.js';
import { PROJECTS_KEY, useProjects } from '../../ui/projects.js';
import { useGitProviders } from '../../ui/git.js';
import { ExpertOnly } from '../../ui/simple.js';
import { Button, Dialog, INPUT } from '../controls.js';
import { providerLabel } from '../repos/MoveProvider.js';
import { fullTime } from '../../ui/format.js';

const LABEL = 'flex flex-col gap-1 text-[12px] text-tx2';
/** The master's body limit of `POST /projects/import`. */
export const IMPORT_MAX_BYTES = 64 * 1024 * 1024;

/** `tasks 12 · milestones 2 · …` (non-zero counts in the archive's order). */
/** What a project archive holds, in the words of the Export dialog (VM-1257: environments are gone, VM-991). */
export const ARCHIVE_CONTENTS =
  'config, repos, tasks, milestones, lanes, memory, prompts with their versions, skills, MCP servers, automations, ' +
  'runbooks, schedules, pause points, task notes, pipelines, waiting follow-ups, pull request and issue links and history';

export function countsText(counts: Record<string, number>): string {
  const parts = Object.entries(counts)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k.replace(/_/g, ' ')} ${n}`);
  return parts.join(' · ') || 'nothing but the project';
}

/** The parts an export can pick (VM-1487), in the Export dialog's words. */
export const PART_LABELS: Record<ProjectArchivePart, string> = {
  settings: 'Settings (config, runbooks, schedules)',
  prompts: 'Prompts',
  skills: 'Skills',
  mcp: 'MCP servers',
  automations: 'Automations',
  pipelines: 'Pipelines',
  lanes: 'Lanes',
  milestones: 'Milestones',
  tasks: 'Tasks (with notes)',
  memory: 'Memory',
  history: 'History',
};

/** File name of a download: `<slug>.vibem-project.json`. */
export const exportFileName = (slug: string) => `${slug}.vibem-project.json`;

/** A file's bytes → its JSON, unpacked first when it is gzip (the CLI's `.json.gz`); throws when it is neither. */
export async function readJsonFile(bytes: Uint8Array): Promise<unknown> {
  let text: string;
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
    text = await new Response(stream).text();
  } else text = new TextDecoder().decode(bytes);
  return JSON.parse(text) as unknown;
}

/** An archive file's bytes → the archive: gzip (the CLI's default `.json.gz`) is unpacked in the browser. */
export async function readArchiveFile(bytes: Uint8Array): Promise<ProjectArchive> {
  let parsed: unknown;
  try {
    parsed = await readJsonFile(bytes);
  } catch {
    throw new Error('Not a project archive: neither JSON nor gzip-compressed JSON.');
  }
  const a = parsed as Partial<ProjectArchive> | null;
  if (!a || a.format !== 'vibem-project-archive') {
    throw new Error('Not a project archive: the file has no "format": "vibem-project-archive".');
  }
  return a as ProjectArchive;
}

/** Saves `text` as a file through the browser. */
export function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Project settings › General: the Export line at the end of the page (VM-773, VM-2778); its dialog has the parts. */
export function ExportProjectRow({ project }: { project: Project }) {
  const [open, setOpen] = useState(false);
  return (
    <ActionRow
      title="Export"
      text="The project as one file, to import on another master or into another project."
      action={<Button onClick={() => setOpen(true)}>Export…</Button>}
    >
      {open ? <ExportProjectDialog project={project} onClose={() => setOpen(false)} /> : null}
    </ActionRow>
  );
}

export function ExportProjectDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const [artifacts, setArtifacts] = useState(false);
  const [transcripts, setTranscripts] = useState(false);
  const [repos, setRepos] = useState(false);
  const [parts, setParts] = useState<ReadonlySet<ProjectArchivePart>>(() => new Set(PROJECT_ARCHIVE_PARTS));
  const [openTasks, setOpenTasks] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const toggle = (part: ProjectArchivePart, on: boolean) => {
    const next = new Set(parts);
    if (on) next.add(part);
    else next.delete(part);
    setParts(next);
  };
  const subset = parts.size < PROJECT_ARCHIVE_PARTS.length;
  const run = useMutation({
    mutationFn: async () => {
      const archive = (await api.ops.exportProject({
        params: { id: project.id },
        query: {
          ...(subset ? { only: PROJECT_ARCHIVE_PARTS.filter((p) => parts.has(p)).join(',') } : {}),
          ...(openTasks && parts.has('tasks') ? { open_tasks: true } : {}),
          ...(artifacts ? { artifacts: true } : {}),
          ...(transcripts ? { transcripts: true } : {}),
          ...(repos ? { repos: true } : {}),
        } as never,
      })) as ProjectArchive;
      const text = JSON.stringify(archive);
      download(exportFileName(project.slug), text);
      return { archive, size: new Blob([text]).size };
    },
    onSuccess: ({ archive, size }) =>
      setDone(
        `Downloaded ${exportFileName(project.slug)} (${formatSize(size)}): ${countsText(
          (archive.counts ?? {}) as Record<string, number>,
        )}.`,
      ),
  });
  return (
    <Dialog
      title={`Export ${project.name}`}
      size="wide"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Close</Button>
          <Button kind="primary" disabled={run.isPending || parts.size === 0} onClick={() => run.mutate()}>
            {run.isPending ? 'Exporting…' : subset ? 'Export parts' : 'Export project'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {/* What the exporter really writes (VM-1257; SPEC §17.44, master projects/export.ts). */}
        <p className="max-w-[72ch] text-tx2">
          The project as one file — {ARCHIVE_CONTENTS} — to import on another master or into another project (Projects ›
          New › Import an archive). Secret values are never exported, only their names. Pick the parts below; settings
          alone make a reusable template.
        </p>
        <fieldset className="flex flex-col gap-1" data-testid="export-parts">
          <legend className="mb-1 text-[12px] text-tx3">Parts (repos always come along)</legend>
          <div className="flex flex-wrap gap-x-4 gap-y-1 max-md:gap-y-0">
            {PROJECT_ARCHIVE_PARTS.map((part) => (
              <label key={part} className="flex items-center gap-2 max-md:min-h-11">
                <input type="checkbox" checked={parts.has(part)} onChange={(e) => toggle(part, e.target.checked)} />
                {PART_LABELS[part]}
              </label>
            ))}
            <label className="flex items-center gap-2 max-md:min-h-11">
              <input
                type="checkbox"
                checked={openTasks}
                disabled={!parts.has('tasks')}
                onChange={(e) => setOpenTasks(e.target.checked)}
              />
              Open tasks only
            </label>
          </div>
        </fieldset>
        {/* 44 px tall labels on phones (VM-367/VM-798): the whole row toggles its checkbox. */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 max-md:gap-y-0">
          <label className="flex items-center gap-2 max-md:min-h-11">
            <input type="checkbox" checked={artifacts} onChange={(e) => setArtifacts(e.target.checked)} />
            Artifact list (metadata only)
          </label>
          <label className="flex items-center gap-2 max-md:min-h-11">
            <input type="checkbox" checked={transcripts} onChange={(e) => setTranscripts(e.target.checked)} />
            Finished runs with transcripts
          </label>
          <label className="flex items-center gap-2 max-md:min-h-11">
            <input type="checkbox" checked={repos} onChange={(e) => setRepos(e.target.checked)} />
            Repo history (git bundles)
          </label>
        </div>
        {run.error ? (
          <p className="text-red" role="alert">
            {errorMessage(run.error)}
          </p>
        ) : done ? (
          <p className="text-tx3" role="status">
            {done}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

const REPO_ACTION: Record<ProjectImportResult['repos'][number]['action'], string> = {
  provisioned: 'new empty repo on this master’s git provider',
  kept: 'connected to its remote again',
  remote: 'linked to the given remote',
  internal: 'the Controller’s workspace on this master',
  skipped: 'not imported (the project keeps its own)',
};

/** What a dry run (or the import) reported: repos, missing secrets and references, notes. */
export function ImportPlan({ result }: { result: ProjectImportResult }) {
  const missing = [
    ...(result.missing_secret_uses
      ? result.missing_secret_uses.map((s) => `secret ${s.name} (${(s.where ?? s.used_as).join(', ')})`)
      : result.missing_secrets.map((s) => `secret ${s}`)),
    ...(result.missing_refs.git_providers ?? []).map((s) => `git provider ${s}`),
    ...result.missing_refs.mcp_servers.map((s) => `MCP server ${s}`),
    ...result.missing_refs.skills.map((s) => `skill ${s}`),
  ];
  return (
    <div className="flex flex-col gap-2 text-[13px]" data-testid="import-plan">
      <p>
        <span className="text-tx3">Brings </span>
        {countsText(result.counts)}
      </p>
      {result.parts && result.parts.length < PROJECT_ARCHIVE_PARTS.length ? (
        <p>
          <span className="text-tx3">Parts </span>
          {result.parts.map((p) => PART_LABELS[p]).join(', ')}
        </p>
      ) : null}
      {result.changes ? (
        <div data-testid="import-changes">
          {result.changes.config.length ? (
            <>
              <p className="text-tx3">Config changes</p>
              <ul className="font-mono text-[12px] [overflow-wrap:anywhere]">
                {result.changes.config.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            </>
          ) : (
            <p className="text-tx3">Config unchanged</p>
          )}
          {result.changes.definition_of_done ? <p className="text-tx3">Definition of done replaced</p> : null}
        </div>
      ) : null}
      {result.repos.length ? (
        <ul className="flex flex-col gap-1">
          {result.repos.map((r) => (
            <li key={r.name} className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span className="font-mono">{r.name}</span>
              <Pill tone="tx3">{r.role}</Pill>
              <span className="text-tx2">
                {r.action === 'internal' && r.history
                  ? 'the Controller’s workspace on this master, its branches replaced by the archived history'
                  : r.history
                    ? 'new repo on this master’s git provider with its history'
                    : REPO_ACTION[r.action]}
              </span>
              {r.remote ? (
                <span className="min-w-0 font-mono text-[12px] [overflow-wrap:anywhere] text-tx3">{r.remote}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {missing.length ? (
        <p className="text-yellow">Missing on this master (add them before runs need them): {missing.join(', ')}.</p>
      ) : null}
      {result.notes.length ? (
        <ul className="list-disc pl-5 text-[12px] text-tx2">
          {result.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** The archive's repos that a new project gets: name and archived remote. */
export function archiveRepos(archive: ProjectArchive): { name: string; remote: string }[] {
  return (archive.entities?.repos ?? []).flatMap((r) =>
    typeof r.name === 'string' ? [{ name: r.name, remote: typeof r.remote === 'string' ? r.remote : '' }] : [],
  );
}

/** The import's `git_provider` and `remotes` (VM-2832): only what was chosen; an empty address keeps the default. */
export function importGit(provider: string, remotes: Readonly<Record<string, string>>) {
  const given = Object.entries(remotes)
    .map(([repo, url]) => [repo, url.trim()] as const)
    .filter(([, url]) => url);
  return {
    ...(provider ? { git_provider: provider } : {}),
    ...(given.length ? { remotes: Object.fromEntries(given) } : {}),
  };
}

/** Provider and address per repo of an import (VM-2832), for repos that live elsewhere now. */
export function ImportGitFields({
  providers,
  repos,
  provider,
  remotes,
  onProvider,
  onRemote,
}: {
  providers: readonly GitProviderEntry[];
  repos: readonly { name: string; remote: string }[];
  provider: string;
  remotes: Readonly<Record<string, string>>;
  onProvider: (name: string) => void;
  onRemote: (repo: string, url: string) => void;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="import-git">
      <label className={LABEL}>
        Git provider
        <select className={INPUT} value={provider} onChange={(e) => onProvider(e.target.value)}>
          <option value="">Automatic (archived, else default)</option>
          {providers.map((g) => (
            <option key={g.name} value={g.name}>
              {providerLabel(g)}
            </option>
          ))}
        </select>
      </label>
      {repos.length ? (
        <fieldset className="flex min-w-0 flex-col gap-2">
          <legend className="mb-1 text-[12px] text-tx2">
            Repo addresses. Fill in only those whose history is at another address now.
          </legend>
          {repos.map((r) => (
            <label key={r.name} className={LABEL}>
              <span className="font-mono [overflow-wrap:anywhere]">{r.name}</span>
              <input
                className={`${INPUT} font-mono`}
                aria-label={`Address of ${r.name}`}
                value={remotes[r.name] ?? ''}
                placeholder={r.remote || 'https://… or ssh'}
                autoCapitalize="off"
                spellCheck={false}
                onChange={(e) => onRemote(r.name, e.target.value)}
              />
            </label>
          ))}
        </fieldset>
      ) : null}
    </div>
  );
}

/** A dry run's result with what it was checked for. */
export interface CheckedArchive {
  archive: ProjectArchive;
  key: string;
  result: ProjectImportResult;
}

/** The plan to show: a dry run holds only for the archive and the choices (`key`) it was made with (VM-2677). */
export function planFor(checked: CheckedArchive | null, archive: ProjectArchive | undefined, key: string) {
  return checked && checked.archive === archive && checked.key === key ? checked.result : null;
}

/** A plan that appears below the fields is brought into sight (phones). */
const intoView = (el: HTMLElement | null) => el?.scrollIntoView({ block: 'nearest' });

/** Projects › New › Import an archive (task VM-773). */
export function ImportProjectDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [file, setFile] = useState<{ name: string; archive: ProjectArchive } | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [prefix, setPrefix] = useState('');
  // Where the repos live from now on (VM-2832): the provider ('' = the master's choice) and an address per repo.
  const [provider, setProvider] = useState('');
  const [remotes, setRemotes] = useState<Record<string, string>>({});
  const providers = useGitProviders();
  const [checked, setChecked] = useState<CheckedArchive | null>(null);
  // Into an existing project (VM-1487): its slug, and how the archived config meets its own.
  const [into, setInto] = useState('');
  const [settings, setSettings] = useState<'merge' | 'replace'>('merge');
  const projects = useProjects();
  // The Controller's workspace (VM-1542) goes into this master's internal project: no name, no prefix.
  const internal = Boolean(file?.archive.source.internal);
  const options = {
    ...(name.trim() && !internal && !into ? { name: name.trim() } : {}),
    ...(prefix.trim() && !internal && !into ? { key_prefix: prefix.trim().toUpperCase() } : {}),
    ...(into && !internal ? { into, settings } : {}),
    // An existing project keeps its provider and repos; so does the Controller.
    ...(internal || into ? {} : importGit(provider, remotes)),
  };
  const body = (dry: boolean) => ({ archive: file!.archive, ...options, ...(dry ? { dry_run: true } : {}) });
  const key = JSON.stringify(options);
  const plan = planFor(checked, file?.archive, key); // after a change the archive is checked again
  const check = useMutation({
    // What an earlier import failed with says nothing about this check (VM-2677).
    onMutate: () => run.reset(),
    mutationFn: async () => {
      const { archive } = file!;
      const result = (await api.ops.importProject({ body: body(true) as never })) as ProjectImportResult;
      return { archive, key, result };
    },
    onSuccess: setChecked,
  });
  const run = useMutation({
    mutationFn: () => api.ops.importProject({ body: body(false) as never }) as Promise<ProjectImportResult>,
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: PROJECTS_KEY });
      onClose();
      if (r.project) void navigate(r.project.internal ? '/controller' : `/projects/${r.project.slug}/board`);
      if (r.project && r.changes) void qc.invalidateQueries({ queryKey: ['projects'] });
    },
  });
  const pick = async (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    setFile(null);
    setChecked(null);
    // Another archive starts from its own values: nothing chosen for the one before stays (VM-2677).
    setName('');
    setPrefix('');
    setInto('');
    setSettings('merge');
    setProvider('');
    setRemotes({});
    setFileError(null);
    check.reset();
    run.reset();
    if (!f) return;
    if (f.size > IMPORT_MAX_BYTES * 4) {
      setFileError('The file is too large for an import.');
      return;
    }
    try {
      const archive = await readArchiveFile(new Uint8Array(await f.arrayBuffer()));
      setFile({ name: f.name, archive });
      setName(archive.project && typeof archive.project.name === 'string' ? archive.project.name : '');
    } catch (err) {
      setFileError((err as Error).message);
    }
  };
  const busy = check.isPending || run.isPending;
  // With a plan on screen its check passed: only the import itself can have failed.
  const error = plan ? run.error : (check.error ?? run.error);
  const source = file?.archive.source;
  return (
    <Dialog
      title="Import a project"
      onClose={onClose}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          {plan ? (
            <Button kind="primary" disabled={busy} onClick={() => run.mutate()}>
              {run.isPending
                ? 'Importing…'
                : internal
                  ? 'Import into the Controller'
                  : into
                    ? `Import into ${into}`
                    : 'Import project'}
            </Button>
          ) : (
            <Button kind="primary" disabled={!file || busy} onClick={() => check.mutate()}>
              {check.isPending ? 'Checking…' : 'Check archive'}
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <p className="text-[13px] text-tx2">
          A project archive from Project settings › Export
          <ExpertOnly>
            {' '}
            or <code className="font-mono">vibem project export</code>
          </ExpertOnly>{' '}
          (<span className="font-mono">.json</span> or <span className="font-mono">.json.gz</span>). It becomes a new
          project here, or goes into an existing one: its config merges (or is replaced), what it has already stays.
        </p>
        <label className={LABEL}>
          Archive
          <input
            type="file"
            accept=".json,.gz,application/json,application/gzip"
            className="text-[13px] text-tx file:mr-3 file:rounded-md file:border file:border-bd file:bg-s2 file:px-3 file:py-1.5 file:text-[13px] file:text-tx"
            onChange={(e) => void pick(e)}
          />
        </label>
        {fileError ? (
          <p className="-mt-1 text-[12px] text-red" role="alert">
            {fileError}
          </p>
        ) : null}
        {file && source ? (
          <p className="text-[12px] text-tx3">
            <span className="font-mono text-tx2">{source.slug}</span> ({source.key_prefix}) exported{' '}
            {fullTime(file.archive.exported_at)} from VibeMachine {source.version}
          </p>
        ) : null}
        {internal ? (
          <p className="text-[12px] text-tx2">
            The Controller’s workspace: it goes into the Controller here (its tasks, memory and prompts are added, its
            workspace history replaces the one here).
          </p>
        ) : null}
        {file && !internal ? (
          <div className="grid grid-cols-[minmax(0,1fr)_160px] gap-3 max-md:grid-cols-1">
            <label className={LABEL}>
              Import into
              <select
                className={INPUT}
                value={into}
                onChange={(e) => {
                  setInto(e.target.value);
                }}
              >
                <option value="">a new project</option>
                {(projects.data ?? [])
                  .filter((p) => !p.internal)
                  .map((p) => (
                    <option key={p.id} value={p.slug}>
                      {p.name} ({p.key_prefix})
                    </option>
                  ))}
              </select>
            </label>
            {into ? (
              <label className={LABEL}>
                Settings
                <select
                  className={INPUT}
                  value={settings}
                  onChange={(e) => {
                    setSettings(e.target.value as 'merge' | 'replace');
                  }}
                >
                  <option value="merge">merge</option>
                  <option value="replace">replace</option>
                </select>
              </label>
            ) : null}
          </div>
        ) : null}
        {file && !internal && !into ? (
          <div className="grid grid-cols-[minmax(0,1fr)_120px] gap-3 max-md:grid-cols-1">
            <label className={LABEL}>
              Name
              <input
                className={INPUT}
                value={name}
                maxLength={100}
                onChange={(e) => {
                  setName(e.target.value);
                }}
              />
            </label>
            <label className={LABEL}>
              Key prefix
              <input
                className={`${INPUT} font-mono uppercase`}
                value={prefix}
                maxLength={10}
                placeholder={source?.key_prefix ?? 'auto'}
                onChange={(e) => {
                  setPrefix(e.target.value);
                }}
              />
            </label>
          </div>
        ) : null}
        {file && !internal && !into ? (
          <ExpertOnly>
            <ImportGitFields
              providers={providers.data ?? []}
              repos={archiveRepos(file.archive)}
              provider={provider}
              remotes={remotes}
              onProvider={setProvider}
              onRemote={(repo, url) => setRemotes((r) => ({ ...r, [repo]: url }))}
            />
          </ExpertOnly>
        ) : null}
        {plan ? (
          <div ref={intoView}>
            <ImportPlan result={plan} />
          </div>
        ) : null}
        {error ? (
          <p className="text-[13px] text-red" role="alert">
            {errorMessage(error)}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
