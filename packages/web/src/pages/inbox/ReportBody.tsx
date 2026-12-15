/**
 * The body of a weekly project report (task VM-1778): the master's markdown (done by milestone, next, stuck, spend,
 * decisions) and, instead of its `### Screenshots` link list, a thumbnail grid of the UI changes of the week that opens
 * the lightbox. Two thumbnails per row on a phone.
 */
import { useState } from 'react';
import { Markdown } from '../../transcript/markdown.js';
import { Lightbox } from '../../ui/Lightbox.js';

export interface ReportShot {
  name: string;
  src: string;
}

const HEADING = /^#{2,3} Screenshots\s*$/;
const LINK = /^- \[([^\]\n]+)\]\((\/api\/v1\/artifacts\/[A-Za-z0-9_-]+\/content)\)\s*$/;

/** The report's screenshot links and its markdown without them (the Screenshots section ends at the next heading). */
export function splitReportShots(context: string): { text: string; shots: ReportShot[] } {
  const shots: ReportShot[] = [];
  const kept: string[] = [];
  let inShots = false;
  for (const line of context.split('\n')) {
    if (HEADING.test(line)) {
      inShots = true;
      continue;
    }
    if (inShots && /^#{1,6} /.test(line)) inShots = false;
    if (inShots) {
      const m = LINK.exec(line);
      if (m) shots.push({ name: m[1]!, src: m[2]! });
      else if (line.trim()) kept.push(line);
      continue;
    }
    kept.push(line);
  }
  return {
    text: kept
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
    shots,
  };
}

export function ReportBody({ context }: { context: string }) {
  const [viewing, setViewing] = useState<number | null>(null);
  const { text, shots } = splitReportShots(context);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div
        className="rounded-md bg-s2 p-3 text-[13px] leading-[1.45] break-words max-md:text-[14px]"
        data-testid="report-body"
      >
        <Markdown text={text} breaks />
      </div>
      {shots.length ? (
        <div className="flex min-w-0 flex-col gap-1.5">
          <p className="text-[12px] font-semibold text-tx2">UI changes</p>
          <ul className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-2 max-md:grid-cols-2">
            {shots.map((s, i) => (
              <li key={s.src} className="min-w-0">
                <button
                  type="button"
                  aria-label={`View ${s.name}`}
                  onClick={() => setViewing(i)}
                  className="flex w-full min-w-0 flex-col gap-1 rounded-md border border-bd p-1.5 text-start hover:bg-s2"
                >
                  <img
                    src={s.src}
                    alt=""
                    loading="lazy"
                    className="aspect-[4/3] w-full rounded-sm bg-s2 object-cover object-top"
                  />
                  <span className="truncate text-[11px] text-tx2" title={s.name}>
                    {s.name}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {viewing !== null ? (
        <Lightbox images={shots} index={viewing} onIndex={setViewing} onClose={() => setViewing(null)} />
      ) : null}
    </div>
  );
}
