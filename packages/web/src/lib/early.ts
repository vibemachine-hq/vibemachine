/**
 * Answers the page asked for before the app was loaded (VM-3078): the inline script of `index.html` requests the session
 * and, on a board, its project and first tasks while the browser still fetches and starts the bundle. What is there when
 * the app starts goes into its query cache (`seedEarly.ts`), so the first render has the board; the API client takes
 * what comes later, for exactly the same URL ({@link takeEarly}). Each answer is used once.
 */
export interface EarlyAnswer {
  at: number;
  answer: Promise<Response>;
  /** The parsed body, once it is there. */
  data?: unknown;
}

declare global {
  /** `done`: the last answer is there, or one failed. */
  var __vibemEarly: { answers: Record<string, EarlyAnswer>; done: Promise<unknown> } | undefined;
}

/** An answer older than this is asked for again (a tab suspended while it loaded). */
export const EARLY_MAX_AGE_MS = 10_000;

let used = false;

/** Takes the parsed answers that are there by now, by URL. */
export function takeArrived(now = Date.now()): { url: string; at: number; data: unknown }[] {
  const answers = globalThis.__vibemEarly?.answers ?? {};
  return Object.entries(answers).flatMap(([url, { at, data }]) => {
    if (data === undefined || now - at > EARLY_MAX_AGE_MS) return [];
    delete answers[url];
    used = true;
    return [{ url, at, data }];
  });
}

/** The early answer to a GET of `url`, once; null when there is none, it is too old or it failed. */
export async function takeEarly(url: string, method: string | undefined, now = Date.now()): Promise<Response | null> {
  const answers = globalThis.__vibemEarly?.answers;
  const hit = answers?.[url];
  if (!answers || !hit || (method ?? 'GET') !== 'GET') return null;
  delete answers[url];
  if (now - hit.at > EARLY_MAX_AGE_MS) return null;
  const res = await hit.answer.catch(() => null);
  if (!res?.ok) return null;
  used = true;
  return res;
}

/**
 * Whether the app started on early answers, told once: events between them and the opened event socket were missed, so
 * what they filled is asked for again then.
 */
export function startedEarly(): boolean {
  const was = used;
  used = false;
  return was;
}
