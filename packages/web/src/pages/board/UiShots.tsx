/**
 * Before/after screenshots of UI work (task VM-1777) on the task page and the review card: the runs' `ui-<phase>-
 * <width>-<screen>` screenshots paired per screen and width (before | after | the test run's), and a link to try the
 * change — the one a run recorded (`ui-preview.url`) and the live previews of the task's running run. Shares the task's
 * attachment query with the Attachments section, which leaves these pictures out; renders nothing when the task has neither.
 */
import { useQuery } from '@tanstack/react-query';
import { UI_PREVIEW_ARTIFACT, uiPreviewUrl, type Artifact, type RunMonitor, type UiShotPair } from '@vibem/shared';
import { ExternalLink } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { api } from '../../lib/api.js';
import { Lightbox } from '../../ui/Lightbox.js';
import { loadTaskArtifacts, taskAttachmentsKey, uiShotPairs } from './TaskAttachments.js';
import { contentUrl } from '../runs/contentUrl.js';
import { useTaskRuns } from './taskRuns.js';

const PHASE_LABEL = { before: 'Before', after: 'After', test: 'Test run' } as const;

/** The pairs of a task's artifacts (raster images only) and its newest recorded preview link artifact. */
export function uiShotsOf(items: readonly Artifact[]): { pairs: UiShotPair<Artifact>[]; preview: Artifact | null } {
  const preview =
    items.filter((a) => a.name === UI_PREVIEW_ARTIFACT).sort((a, b) => (a.created_at < b.created_at ? 1 : -1))[0] ??
    null;
  return { pairs: uiShotPairs(items), preview };
}

/** The shots a pair has, in the order before, after, test. */
export function pairShots(p: UiShotPair<Artifact>): { phase: keyof typeof PHASE_LABEL; shot: Artifact }[] {
  return (['before', 'after', 'test'] as const).flatMap((phase) => (p[phase] ? [{ phase, shot: p[phase] }] : []));
}

/** The pairs of each screen, in the order of the pairs (desktop before phone). */
export function shotScreens(pairs: readonly UiShotPair<Artifact>[]): UiShotPair<Artifact>[][] {
  const screens = new Map<string, UiShotPair<Artifact>[]>();
  for (const p of pairs) screens.set(p.screen, [...(screens.get(p.screen) ?? []), p]);
  return [...screens.values()];
}

/** What a screen's pictures lack, in words instead of an empty frame (VM-2754). */
export function missingNotes(screen: readonly UiShotPair<Artifact>[]): string[] {
  const note = (missing: readonly UiShotPair<Artifact>[], all: string, some: string) =>
    !missing.length
      ? []
      : missing.length === screen.length
        ? [all]
        : [`${missing.map((p) => `${p.width} px`).join(', ')}: ${some}`];
  return [
    ...note(
      screen.filter((p) => !p.before),
      'New page, no earlier picture',
      'no earlier picture',
    ),
    ...note(
      screen.filter((p) => !p.after && !p.test),
      'No picture after the change',
      'no picture after the change',
    ),
  ];
}

/** Height of every picture where there is room; a row that is too wide shrinks all its pictures alike. */
const SHOT_HEIGHT = 200;
const isPhone = (width: number) => width < 768;
const shotWidth = (width: number) => Math.round(SHOT_HEIGHT * (isPhone(width) ? 9 / 16 : 16 / 10));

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
    queryFn: () => loadTaskArtifacts(taskId),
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
      {shotScreens(pairs).map((screen) => {
        const name = screen[0]!.screen;
        const shots = screen.flatMap((p) => pairShots(p).map((c) => c.shot));
        // One picture per width: always one row, the phone one beside the wide one. More: a width that does not fit wraps.
        const oneRow = shots.length === screen.length && screen.length <= 2;
        const notes = missingNotes(screen);
        return (
          <div key={name} className="flex min-w-0 flex-col gap-1.5" data-testid="ui-shot-screen">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-[12px]">
              <span className="max-w-full min-w-0 truncate font-mono text-tx" title={name}>
                {name}
              </span>
              {notes.map((n) => (
                <span key={n} className="text-tx3">
                  {n}
                </span>
              ))}
            </div>
            <div className={`flex min-w-0 gap-3 ${oneRow ? '' : 'flex-wrap'}`}>
              {screen.map((p) => (
                <figure key={p.width} className="flex min-w-0 flex-col gap-1" data-testid="ui-shot-pair">
                  <figcaption className="text-[12px] whitespace-nowrap text-tx3">{p.width} px</figcaption>
                  <ul className="flex min-w-0 gap-1.5">
                    {pairShots(p).map((c) => (
                      <li key={c.phase} className="flex min-w-0 flex-col gap-1" style={{ width: shotWidth(p.width) }}>
                        <span className="truncate text-[11px] font-semibold tracking-wide text-tx3 uppercase">
                          {PHASE_LABEL[c.phase]}
                        </span>
                        <button
                          type="button"
                          aria-label={`View ${PHASE_LABEL[c.phase].toLowerCase()} of ${name} at ${p.width} px`}
                          onClick={() => setViewing({ list: shots, index: shots.indexOf(c.shot) })}
                          className={`relative block w-full overflow-hidden rounded-md border border-bd bg-s2 hover:border-tx3 ${isPhone(p.width) ? 'aspect-[9/16]' : 'aspect-[16/10]'}`}
                        >
                          <img
                            src={contentUrl(c.shot.id)}
                            alt=""
                            loading="lazy"
                            className="absolute inset-0 size-full object-cover object-top"
                          />
                        </button>
                      </li>
                    ))}
                  </ul>
                </figure>
              ))}
            </div>
          </div>
        );
      })}
      {viewing ? (
        <Lightbox
          images={viewing.list.map((a) => ({ src: contentUrl(a.id), name: a.name, size: a.size }))}
          index={viewing.index}
          onIndex={(index) => setViewing({ ...viewing, index })}
          onClose={() => setViewing(null)}
        />
      ) : null}
    </div>,
  );
}
