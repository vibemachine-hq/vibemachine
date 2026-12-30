/**
 * Run · Artifacts tab (task 377, artboard RunArtifacts): the run's JUnit test report (totals, segmented bar, per-suite
 * table, failing tests), the artifacts table (name, kind, size, retention, open) and the screenshot gallery with
 * "Compare with run …" — the same-named screenshot of an earlier run of the project side by side (`ImageCompare` of
 * the Workbench file viewer). Content comes from `GET /artifacts/:id/content` (same origin, the owner's session).
 */
import { useQuery } from '@tanstack/react-query';
import type { Artifact, Project, Run } from '@vibem/shared';
import { Columns2, ExternalLink, Maximize2, X } from 'lucide-react';
import { useState } from 'react';
import { api } from '../../lib/api.js';
import { ago, fullTime, plural } from '../../ui/format.js';
import { SortTh, useTableSort } from '../../ui/sort.js';
import {
  Card,
  CardHeader,
  EmptyState,
  Note,
  Pill,
  QueryRefreshError,
  type Tone,
  QueryLoadError,
} from '../../ui/kit.js';
import { Button } from '../controls.js';
import { fileSize } from '../workbench/model.js';
import { ImageCompare } from '../workbench/FileViewer.js';
import { parseJunit, testTime, type JunitReport } from './junit.js';
import { LIVE_STATUSES, shortRun } from './model.js';
import { BAR_INPUT } from '../../ui/fields.js';
import { contentUrl } from './contentUrl.js';
import { Lightbox } from '../../ui/Lightbox.js';
import { openPictures } from '../../ui/pictureViewer.js';

export const runArtifactsKey = (runId: string) => ['artifacts', 'run', runId] as const;
export const projectScreenshotsKey = (projectId: string) => ['artifacts', 'screenshots', projectId] as const;
export const artifactTextKey = (id: string) => ['artifacts', 'text', id] as const;

/** The run's artifacts (one page of the API's maximum; runs upload far fewer). */
export function useRunArtifacts(runId: string) {
  return useQuery({
    queryKey: runArtifactsKey(runId),
    queryFn: async () => (await api.ops.listArtifacts({ query: { run: runId, limit: 500 } })).items as Artifact[],
  });
}

/** Reports are parsed in the browser: JUnit XML artifacts of kind `test_report`. */
export function isJunit(a: Artifact): boolean {
  return a.kind === 'test_report' && (/\bxml\b/i.test(a.mime) || /\.xml$/i.test(a.name));
}

const isImage = (a: Artifact) => /^image\//i.test(a.mime) || /\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(a.name);

/** Pictures the viewer opens; an SVG opens as a file. */
const isPicture = (a: Artifact) => isImage(a) && !/svg/i.test(a.mime);

/** Screenshots of the gallery: kind `screenshot` (images only — an SVG or a PDF stays in the table). */
export function screenshotsOf(items: readonly Artifact[]): Artifact[] {
  return items
    .filter((a) => a.kind === 'screenshot' && isPicture(a))
    .sort((x, y) => x.name.localeCompare(y.name, 'en', { numeric: true }));
}

/**
 * Earlier runs of the project with a screenshot named like one of this run's (`names`), newest first: the candidates
 * for "Compare with run …". A run whose screenshots share no name would only show "No screenshot named …" (VM-1236).
 */
export function compareRuns(
  all: readonly Artifact[],
  run: Pick<Run, 'id'>,
  names: readonly string[],
): { runId: string; at: string }[] {
  const wanted = new Set(names);
  const byRun = new Map<string, string>();
  for (const a of screenshotsOf(all)) {
    // Run ids are ULIDs: lexical order is creation order, so "earlier run" = smaller id.
    if (!a.run_id || a.run_id >= run.id || !wanted.has(a.name)) continue;
    const prev = byRun.get(a.run_id);
    if (!prev || a.created_at > prev) byRun.set(a.run_id, a.created_at);
  }
  return [...byRun.entries()].map(([runId, at]) => ({ runId, at })).sort((x, y) => (x.runId < y.runId ? 1 : -1));
}

/** Days left before `gc` may remove the artifact (an open linked task keeps it longer). */
export function retentionLabel(expiresAt: string, now = Date.now()): string {
  const days = Math.ceil((Date.parse(expiresAt) - now) / 86_400_000);
  if (!Number.isFinite(days)) return '—';
  return days <= 0 ? 'due' : `${days} d`;
}

const KIND_TONE: Record<Artifact['kind'], Tone> = {
  screenshot: 'blue',
  test_report: 'green',
  coverage: 'teal',
  log: 'tx3',
  build: 'yellow',
  diff: 'ac',
  other: 'gray',
  attachment: 'ac',
};
const kindLabel = (k: Artifact['kind']) => k.replace('_', ' ');

export function RunArtifacts({ run, project }: { run: Run; project: Project }) {
  const q = useRunArtifacts(run.id);
  if (q.error && !q.data) return <QueryLoadError what="the artifacts" q={q} />;
  if (!q.data) return <Note>Loading…</Note>;
  const items = q.data;
  if (items.length === 0) {
    return (
      <EmptyState title="No artifacts">
        {run.mode === 'chat' || run.mode === 'controller'
          ? `Files and screenshots this ${run.mode === 'chat' ? 'chat' : 'controller session'} uploads appear here.`
          : LIVE_STATUSES.has(run.status)
            ? 'Screenshots, test reports and logs the run uploads appear here.'
            : 'This run uploaded no screenshots, test reports or logs.'}
      </EmptyState>
    );
  }
  const reports = items.filter(isJunit);
  const shots = screenshotsOf(items);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <QueryRefreshError what="the artifacts" q={q} />
      {reports.map((a) => (
        <TestReportCard key={a.id} artifact={a} />
      ))}
      <ArtifactsTable items={items} />
      {shots.length > 0 ? <ScreenshotGallery run={run} project={project} shots={shots} /> : null}
    </div>
  );
}

function useArtifactText(a: Artifact) {
  return useQuery({
    queryKey: artifactTextKey(a.id),
    queryFn: async () => {
      const res = await fetch(contentUrl(a.id), { credentials: 'same-origin' });
      if (!res.ok) throw new Error(`could not load ${a.name} (HTTP ${res.status})`);
      return res.text();
    },
    staleTime: Infinity,
  });
}

function TestReportCard({ artifact }: { artifact: Artifact }) {
  const q = useArtifactText(artifact);
  const report = q.data === undefined ? undefined : parseJunit(q.data);
  return (
    <Card>
      <CardHeader
        title="Test report"
        right={
          <span className="font-mono">
            {report ? `${artifact.name} · ${plural(report.suites.length, 'suite')}` : artifact.name}
          </span>
        }
      />
      {q.error ? (
        <QueryLoadError what="the test report" q={q} />
      ) : report === undefined ? (
        <Note>Loading…</Note>
      ) : report === null ? (
        <Note>{`${artifact.name} is not a JUnit XML report.`}</Note>
      ) : (
        <TestReport report={report} />
      )}
    </Card>
  );
}

const FAILURES_SHOWN = 5;

export function TestReport({ report: r }: { report: JunitReport }) {
  const total = r.passed + r.failed + r.skipped;
  const pct = (n: number) => (total ? `${(n / total) * 100}%` : '0%');
  return (
    <div className="flex flex-col gap-3 px-4 py-3">
      <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1 text-[13px]">
        <span>
          <b className="text-[20px] font-[650] text-green">{r.passed}</b> passed
        </span>
        <span>
          <b className={`text-[20px] font-[650] ${r.failed ? 'text-red' : 'text-tx3'}`}>{r.failed}</b> failed
        </span>
        <span>
          <b className="text-[20px] font-[650] text-tx3">{r.skipped}</b> skipped
        </span>
      </div>
      <div
        className="flex h-2 overflow-hidden rounded-full bg-s3"
        role="img"
        aria-label={`${r.passed} passed, ${r.failed} failed, ${r.skipped} skipped`}
      >
        <span className="bg-green" style={{ width: pct(r.passed) }} />
        <span className="bg-red" style={{ width: pct(r.failed) }} />
        <span className="bg-tx3 opacity-50" style={{ width: pct(r.skipped) }} />
      </div>
      <table className="w-full table-fixed text-[13px]">
        <colgroup>
          <col />
          <col className="w-[64px] max-md:w-[44px]" />
          <col className="w-[64px] max-md:w-[44px]" />
          <col className="w-[64px] max-md:w-[44px]" />
          <col className="w-[72px] max-md:w-[60px]" />
        </colgroup>
        <thead>
          <tr className="border-b border-bd text-[11px] font-semibold tracking-wide text-tx3 uppercase">
            <th className="py-1.5 pr-2">Suite</th>
            <th className="px-1 text-right" title="Passed">
              <span className="max-md:hidden">Passed</span>
              <span className="md:hidden" aria-hidden="true">
                ✓
              </span>
            </th>
            <th className="px-1 text-right" title="Failed">
              <span className="max-md:hidden">Failed</span>
              <span className="md:hidden" aria-hidden="true">
                ✕
              </span>
            </th>
            <th className="px-1 text-right" title="Skipped">
              <span className="max-md:hidden">Skipped</span>
              <span className="md:hidden" aria-hidden="true">
                –
              </span>
            </th>
            <th className="pl-1 text-right">Time</th>
          </tr>
        </thead>
        <tbody>
          {r.suites.map((s, i) => (
            <tr key={`${s.name}-${i}`} className="border-b border-bd last:border-0">
              {/* Wraps instead of truncating: suite names are what tells the rows apart (task 398). */}
              <td className="py-1.5 pr-2 font-mono text-[12px] [overflow-wrap:anywhere]" title={s.name}>
                {s.name}
              </td>
              <td className="px-1 text-right font-mono text-[12px]">{s.passed}</td>
              <td className={`px-1 text-right font-mono text-[12px] ${s.failed ? 'font-semibold text-red' : ''}`}>
                {s.failed}
              </td>
              <td className="px-1 text-right font-mono text-[12px] text-tx3">{s.skipped}</td>
              <td className="pl-1 text-right font-mono text-[12px] text-tx2">{testTime(s.time)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {r.failures.slice(0, FAILURES_SHOWN).map((f, i) => (
        <section
          key={`${f.suite}-${f.name}-${i}`}
          aria-label={`Failed: ${f.name}`}
          className="flex min-w-0 flex-col gap-1 rounded-md border border-bd border-l-2 border-l-[var(--red)] bg-[color-mix(in_srgb,var(--red)_6%,transparent)] px-3 py-2"
        >
          <p className="font-mono text-[12px] font-semibold break-all text-red">{`✕ ${f.name}`}</p>
          {f.message ? <p className="text-[12px] break-words">{f.message}</p> : null}
          {f.detail && f.detail !== f.message ? (
            <pre className="max-h-40 overflow-auto font-mono text-[11px] whitespace-pre-wrap text-tx2">{f.detail}</pre>
          ) : null}
          <p className="font-mono text-[11px] break-all text-tx3">
            {f.location || [f.suite, f.classname].filter(Boolean).join(' · ')}
          </p>
        </section>
      ))}
      {r.failures.length > FAILURES_SHOWN ? (
        <p className="text-[12px] text-tx3">{`+${r.failures.length - FAILURES_SHOWN} more failing tests in the report`}</p>
      ) : null}
    </div>
  );
}

function ArtifactsTable({ items: all }: { items: readonly Artifact[] }) {
  // Sortable headers (VM-1015); default newest first.
  const table = useTableSort<Artifact>(
    {
      name: { value: (a) => a.name },
      kind: { value: (a) => kindLabel(a.kind) },
      size: { value: (a) => a.size, first: 'desc' },
      retention: { value: (a) => a.expires_at, first: 'desc' },
      time: { value: (a) => a.created_at, first: 'desc' },
    },
    { param: 'asort' },
  );
  const sortProps = { sort: table.sort, onSort: table.toggle };
  const items = table.sorted(all);
  const pictures = items.filter(isPicture);
  const link = 'inline-flex items-center gap-1 text-[12px] text-blue hover:underline max-md:min-h-11';
  const open = (a: Artifact) =>
    isPicture(a) ? (
      <button
        type="button"
        aria-label={`Open ${a.name}`}
        onClick={(e) => openPictures(pictures.map(pictureOf), pictures.indexOf(a), e.currentTarget)}
        className={link}
      >
        <Maximize2 size={12} aria-hidden="true" />
        open
      </button>
    ) : (
      <a href={contentUrl(a.id)} target="_blank" rel="noreferrer" aria-label={`Open ${a.name}`} className={link}>
        <ExternalLink size={12} aria-hidden="true" />
        open
      </a>
    );
  return (
    <Card>
      <CardHeader title="Artifacts" right={<span className="font-mono">{items.length}</span>} />
      <table className="w-full table-fixed text-[13px] max-md:hidden">
        <colgroup>
          <col />
          <col className="w-[120px]" />
          <col className="w-[90px]" />
          <col className="w-[90px]" />
          <col className="w-[80px]" />
        </colgroup>
        <thead>
          <tr className="border-b border-bd text-[11px] font-semibold tracking-wide text-tx3 uppercase">
            <SortTh className="py-1.5 pr-2 pl-4" label="Artifact" k="name" {...sortProps} />
            <SortTh className="px-2" label="Kind" k="kind" {...sortProps} />
            <SortTh className="px-2 text-right" label="Size" k="size" right {...sortProps} />
            <SortTh className="px-2 text-right" label="Retention" k="retention" right {...sortProps} />
            <th className="relative pr-4 pl-2 text-right">
              <span className="sr-only">Open</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {items.map((a) => (
            <tr key={a.id} className="border-b border-bd last:border-0">
              <td className="truncate py-2 pr-2 pl-4 font-mono text-[12px]" title={`${a.name} · ${a.mime}`}>
                {a.name}
              </td>
              <td className="px-2">
                <Pill tone={KIND_TONE[a.kind]}>{kindLabel(a.kind)}</Pill>
              </td>
              <td className="px-2 text-right font-mono text-[12px] text-tx2">{fileSize(a.size)}</td>
              <td className="px-2 text-right text-[12px] text-tx2" title={`removed after ${fullTime(a.expires_at)}`}>
                {retentionLabel(a.expires_at)}
              </td>
              <td className="pr-4 pl-2 text-right">{open(a)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <ul className="divide-y divide-bd md:hidden">
        {items.map((a) => (
          <li key={a.id} className="flex min-w-0 items-center gap-2 px-3 py-1">
            <span className="flex min-w-0 flex-1 flex-col gap-0.5 py-1.5">
              <span className="truncate font-mono text-[12px]" title={a.name}>
                {a.name}
              </span>
              <span className="flex flex-wrap items-center gap-x-2 text-[11px] text-tx3">
                <Pill tone={KIND_TONE[a.kind]}>{kindLabel(a.kind)}</Pill>
                <span>{fileSize(a.size)}</span>
                <span title={`removed after ${fullTime(a.expires_at)}`}>{`kept ${retentionLabel(a.expires_at)}`}</span>
              </span>
            </span>
            {open(a)}
          </li>
        ))}
      </ul>
    </Card>
  );
}

const pictureOf = (a: Artifact) => ({ src: contentUrl(a.id), name: a.name, size: a.size });

function ScreenshotGallery({ run, project, shots }: { run: Run; project: Project; shots: Artifact[] }) {
  const [selected, setSelected] = useState(shots[0]!.id);
  const [against, setAgainst] = useState<string | null>(null);
  const [viewing, setViewing] = useState(false);
  const earlier = useQuery({
    queryKey: projectScreenshotsKey(project.id),
    queryFn: async () =>
      (
        await api.ops.listArtifacts({
          query: { project: project.id, filter: { kind: 'screenshot' }, limit: 500 } as never,
        })
      ).items as Artifact[],
  });
  const candidates = earlier.data
    ? compareRuns(
        earlier.data,
        run,
        shots.map((s) => s.name),
      )
    : [];
  const current = shots.find((s) => s.id === selected) ?? shots[0]!;
  const twin =
    against && earlier.data
      ? screenshotsOf(earlier.data)
          .filter((a) => a.run_id === against && a.name === current.name)
          .sort((x, y) => (x.created_at < y.created_at ? 1 : -1))[0]
      : undefined;
  // While two runs are compared, full screen flips between the pair; else through the gallery.
  const [comparedAt, setComparedAt] = useState(0);
  const compared = twin
    ? [current, twin].map((a) => ({ ...pictureOf(a), label: `${a.name} · ${shortRun(a.run_id ?? run.id)}` }))
    : null;
  return (
    <Card>
      <CardHeader
        title="Screenshots"
        right={<span>{`${shots.length}${against ? ` · compared with ${shortRun(against)}` : ''}`}</span>}
      />
      <div className="flex flex-col gap-3 py-1">
        <ImageCompare
          onFullScreen={() => setViewing(true)}
          main={{
            src: contentUrl(current.id),
            label: `${current.name} · ${shortRun(run.id)}`,
            // ULIDs sort by time: the later run's screenshot is the newer pane (VM-393).
            newer: !!twin && !!against && run.id > against,
          }}
          other={
            against
              ? twin
                ? { src: contentUrl(twin.id), label: `${twin.name} · ${shortRun(against)}`, newer: against > run.id }
                : {
                    src: null,
                    label: shortRun(against),
                    error: `No screenshot named ${current.name} in ${shortRun(against)}.`,
                  }
              : null
          }
          controls={
            candidates.length > 0 ? (
              <>
                <label className="flex min-w-0 items-center gap-1.5 text-[12px] text-tx3">
                  <Columns2 size={14} aria-hidden="true" />
                  <select
                    aria-label="Compare with run"
                    value={against ?? ''}
                    onChange={(e) => setAgainst(e.target.value || null)}
                    className={`${BAR_INPUT} max-w-[240px]`}
                  >
                    <option value="">Compare with run…</option>
                    {candidates.map((c) => (
                      <option key={c.runId} value={c.runId}>
                        {`${shortRun(c.runId)} · ${ago(c.at)}`}
                      </option>
                    ))}
                  </select>
                </label>
                {against ? (
                  <Button label="Close compare" onClick={() => setAgainst(null)}>
                    <X size={14} aria-hidden="true" />
                  </Button>
                ) : null}
              </>
            ) : null
          }
        />
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-2 px-3 pb-2 max-md:grid-cols-2">
          {shots.map((s) => (
            <li key={s.id} className="min-w-0">
              <button
                type="button"
                aria-pressed={s.id === current.id}
                aria-label={`Show ${s.name}`}
                onClick={() => setSelected(s.id)}
                className={`flex w-full min-w-0 flex-col gap-1 rounded-md border p-1.5 text-start hover:bg-s2 ${
                  s.id === current.id ? 'border-[var(--ac)] ring-1 ring-[var(--ac)]' : 'border-bd'
                }`}
              >
                <img
                  src={contentUrl(s.id)}
                  alt=""
                  loading="lazy"
                  className="aspect-[4/3] w-full rounded-sm bg-s2 object-cover object-top"
                />
                <span className="truncate font-mono text-[11px] text-tx2" title={s.name}>
                  {s.name}
                </span>
              </button>
            </li>
          ))}
        </ul>
        <p className="px-3 pb-2 text-[12px] text-tx3">
          {candidates.length > 0
            ? 'Pick a screenshot to view it; “Compare with run” puts the same-named screenshot of an earlier run beside it.'
            : 'Pick a screenshot to view it.'}
        </p>
      </div>
      {viewing ? (
        <Lightbox
          images={compared ?? shots.map(pictureOf)}
          index={compared ? comparedAt : shots.indexOf(current)}
          onIndex={(i) => (compared ? setComparedAt(i) : setSelected(shots[i]!.id))}
          onClose={() => {
            setViewing(false);
            setComparedAt(0);
          }}
        />
      ) : null}
    </Card>
  );
}
