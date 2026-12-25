/**
 * The log of a job (VM-2536): the API pages it oldest first with at most 500 lines a page, so one page of a long job
 * ends before the error. The master keeps about 2000 lines per job: the first 500 and
 * the newest, with a line that says how many it left out between them (VM-2907).
 */
import type { JobLogLine } from '@vibem/shared';
import { api } from './api.js';

/** Page size of each request (the API's maximum). */
export const JOB_LOG_PAGE = 500;

/** The whole log of a job. With the lines `known` so far only the newer ones are read (a poll of a running job). */
export async function readJobLog(id: string, known: readonly JobLogLine[] = []): Promise<JobLogLine[]> {
  const lines = [...known];
  for (;;) {
    const last = lines.at(-1)?.seq;
    const page = (await api.ops.listJobLogs({
      params: { id },
      query: { limit: JOB_LOG_PAGE, ...(last === undefined ? {} : { filter: { seq: { gt: String(last) } } }) } as never,
    })) as { items: JobLogLine[]; next_cursor?: string | null };
    // Only lines past the last one: an answer that does not move on cannot loop or repeat lines.
    const fresh = page.items.filter((l) => last === undefined || l.seq > last);
    lines.push(...fresh);
    if (!page.next_cursor || fresh.length === 0) return lines;
  }
}
