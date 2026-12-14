/**
 * Before/after screenshots of UI work (task VM-1777) on the task page and the review card: the runs' `ui-<phase>-
 * <width>-<screen>` screenshots paired per screen and width (before | after | the test run's), and a link to try the
 * change — the one a run recorded (`ui-preview.url`) and the live previews of the task's running run. Shares the task's
 * attachment query with the Attachments section; renders nothing when the task has neither.
 */
import { useQuery } from '@tanstack/react-query';
import {
  pairUiShots,
  UI_PREVIEW_ARTIFACT,
  uiPreviewUrl,
  type Artifact,
  type RunMonitor,
  type UiShotPair,
} from '@vibem/shared';
import { ExternalLink } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { api } from '../../lib/api.js';
import { Lightbox } from '../../ui/Lightbox.js';
import { contentUrl } from '../runs/RunArtifacts.js';
import { isViewableImage, taskAttachmentsKey } from './TaskAttachments.js';
import { useTaskRuns } from './TaskDrawer.js';

const PHASE_LABEL = { before: 'Before', after: 'After', test: 'Test run' } as const;

/** The pairs of a task's artifacts (raster images only) and its newest recorded preview link artifact. */
export function uiShotsOf(items: readonly Artifact[]): { pairs: UiShotPair<Artifact>[]; preview: Artifact | null } {
  const preview =
    items.filter((a) => a.name === UI_PREVIEW_ARTIFACT).sort((a, b) => (a.created_at < b.created_at ? 1 : -1))[0] ??
    null;
  return { pairs: pairUiShots(items.filter(isViewableImage)), preview };
}

/** The shots of one pair in column order (before, after, test), the test column only when there is a test shot. */
export function pairColumns(p: UiShotPair<Artifact>): { phase: keyof typeof PHASE_LABEL; shot: Artifact | null }[] {
  const cols: { phase: keyof typeof PHASE_LABEL; shot: Artifact | null }[] = [
    { phase: 'before', shot: p.before },
    { phase: 'after', shot: p.after },
  ];
  if (p.test) cols.push({ phase: 'test', shot: p.test });
  return cols;
}

/**
 * Grid columns of a pair: side by side, each column capped so phone shots (tall) stay thumbnails on a wide card and
 * desktop shots do not fill a whole page (full width only on a phone).
 */
export function gridCols(count: number, width: number): string {
  const phone = width < 768;
  if (count === 3) return phone ? 'grid-cols-[repeat(3,minmax(0,160px))]' : 'grid-cols-[repeat(3,minmax(0,360px))]';
  return phone ? 'grid-cols-[repeat(2,minmax(0,180px))]' : 'grid-cols-[repeat(2,minmax(0,420px))]';
}

export function UiShots({
  taskId,
  section,
}: {
  taskId: string;
  section: (title: string, body: ReactNode) => ReactNode;
}) {
  const [viewing, setViewing] = useState<{ list: Artifact[]; index: number } | null>(null);
  const list = useQuery({
    queryKey: taskAttachmentsKey(taskId),
    queryFn: async () =>
      (await api.ops.listTaskAttachments({ params: { id: taskId }, query: { limit: 200 } })).items as Artifact[],
  });
  const { pairs, preview } = uiShotsOf(list.data ?? []);
  const recorded = useQuery({
    queryKey: ['artifacts', preview?.id, 'preview-url'],
    queryFn: async () => {
      const res = await fetch(contentUrl(preview!.id), { credentials: 'same-origin' });
      return res.ok ? uiPreviewUrl((await res.text()).slice(0, 4000)) : null;
    },
    enabled: preview !== null,
    staleTime: Infinity,
  });
  const runs = useTaskRuns(taskId);
  const live = runs.data?.find((r) => r.status === 'running') ?? null;
  const monitor = useQuery({
    queryKey: ['runs', live?.id, 'monitor'],
    queryFn: () => api.ops.getRunMonitor({ params: { id: live!.id } }) as Promise<RunMonitor>,
    enabled: live !== null && pairs.length > 0,
    retry: false,
    staleTime: 15_000,
  });
  const links = [
    ...(recorded.data ? [{ href: recorded.data, label: 'Try the change', title: recorded.data }] : []),
    ...(monitor.data?.previews ?? []).map((p) => ({
      href: p.path,
      label: `Live preview :${p.port}`,
      title: `Port ${p.port} of the running run`,
    })),
  ];
  if (!pairs.length && !links.length) return null;
  return section(
    'Before / after',
    <div className="flex min-w-0 flex-col gap-3" data-testid="ui-shots">
      {links.length ? (
        <div className="flex min-w-0 flex-wrap gap-2">
          {links.map((l) => (
            <a
              key={l.href}
              href={l.href}
              target="_blank"
              rel="noopener noreferrer"
              title={l.title}
              data-testid="ui-preview-link"
              className="inline-flex min-h-8 items-center gap-1.5 rounded-md border border-ac px-2.5 text-[12px] font-semibold text-ac hover:bg-s2 max-md:min-h-11 max-md:text-[13px]"
            >
              {l.label} <ExternalLink size={12} aria-hidden="true" />
            </a>
          ))}
        </div>
      ) : null}
      {pairs.map((p) => {
        const cols = pairColumns(p);
        const shots = cols.flatMap((c) => (c.shot ? [c.shot] : []));
        return (
          <figure key={`${p.screen}@${p.width}`} className="flex min-w-0 flex-col gap-1.5" data-testid="ui-shot-pair">
            <figcaption className="flex min-w-0 items-baseline gap-2 text-[12px]">
              <span className="min-w-0 truncate font-mono text-tx" title={p.screen}>
                {p.screen}
              </span>
              <span className="shrink-0 text-tx3">{p.width} px</span>
            </figcaption>
            <ul className={`grid min-w-0 gap-1.5 ${gridCols(cols.length, p.width)}`}>
              {cols.map((c) => (
                <li key={c.phase} className="flex min-w-0 flex-col gap-1">
                  <span className="text-[11px] font-semibold tracking-wide text-tx3 uppercase">
                    {PHASE_LABEL[c.phase]}
                  </span>
                  {c.shot ? (
                    <button
                      type="button"
                      aria-label={`View ${PHASE_LABEL[c.phase].toLowerCase()} of ${p.screen} at ${p.width} px`}
                      onClick={() => setViewing({ list: shots, index: shots.indexOf(c.shot!) })}
                      className="block w-full overflow-hidden rounded-md border border-bd bg-s2 hover:border-tx3"
                    >
                      <img
                        src={contentUrl(c.shot.id)}
                        alt=""
                        loading="lazy"
                        className={`w-full object-cover object-top ${p.width < 768 ? 'aspect-[9/16]' : 'aspect-[16/10]'}`}
                      />
                    </button>
                  ) : (
                    <span
                      className={`flex w-full items-center justify-center rounded-md border border-dashed border-bd px-1 text-center text-[11px] text-tx3 ${p.width < 768 ? 'aspect-[9/16]' : 'aspect-[16/10]'}`}
                    >
                      {c.phase === 'before' ? 'No before shot' : 'No after shot'}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </figure>
        );
      })}
      {viewing ? (
        <Lightbox
          images={viewing.list.map((a) => ({ src: contentUrl(a.id), name: a.name }))}
          index={viewing.index}
          onIndex={(index) => setViewing({ ...viewing, index })}
          onClose={() => setViewing(null)}
        />
      ) : null}
    </div>,
  );
}
