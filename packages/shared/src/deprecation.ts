/**
 * Compatibility policy (task VM-862, docs/COMPATIBILITY.md): deprecated CLI commands, options and API routes carry
 * the version and date they were deprecated, the version and date they go away, and what to use instead. The CLI
 * prints a warning on stderr when one is used, the master answers deprecated routes with `Deprecation` and `Sunset`
 * headers (RFC 9745 / RFC 8594), OpenAPI marks them `deprecated` and MCP tool descriptions say so. Zod-free: the light
 * CLI imports it.
 */

export interface Deprecation {
  /** Release that deprecated it (`0.4.0`). */
  since_version: string;
  /** Day it was deprecated (`2026-12-06`). */
  since_date: string;
  /** First release without it. */
  removal_version: string;
  /** Earliest day it is removed (at least {@link DEPRECATION_WINDOW} after `since_date`). */
  removal_date: string;
  /** What to use instead (`vibem config danger on`, `GET /tasks/:id`). */
  use: string;
  /**
   * The successor route's path under the API prefix (`/integrations?kind=git`): deprecated routes then also answer
   * `Link: </api/v1/…>; rel="successor-version"` (RFC 5829; aliases of the integrations migration, VM-819).
   */
  successor?: string;
}

/** The deprecation window: at least two releases and at least 60 days, whichever ends later. */
export const DEPRECATION_WINDOW = { releases: 2, days: 60 } as const;

const DAY_MS = 86_400_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

/** The one-line notice (`deprecated: vibem x — removed in v0.6.0 on or after 2027-02-04; use vibem y`). */
export function deprecationNotice(what: string, d: Deprecation): string {
  return `deprecated: ${what} — removed in v${d.removal_version} on or after ${d.removal_date}; use ${d.use}`;
}

/** Releases between two versions, counted as minor steps (a major step counts as the window). */
function releasesBetween(from: string, to: string): number {
  const a = VERSION.exec(from);
  const b = VERSION.exec(to);
  if (!a || !b) return -1;
  if (Number(b[1]) > Number(a[1])) return DEPRECATION_WINDOW.releases;
  if (Number(b[1]) < Number(a[1])) return -1;
  return Number(b[2]) - Number(a[2]);
}

/** Problems of a deprecation entry against the policy (empty = fine); used by the guard tests. */
export function deprecationProblems(d: Deprecation): string[] {
  const out: string[] = [];
  if (!DATE.test(d.since_date) || !DATE.test(d.removal_date)) out.push('dates must be YYYY-MM-DD');
  if (!VERSION.test(d.since_version) || !VERSION.test(d.removal_version)) out.push('versions must be x.y.z');
  const days = (Date.parse(d.removal_date) - Date.parse(d.since_date)) / DAY_MS;
  if (!(days >= DEPRECATION_WINDOW.days)) out.push(`removal_date is less than ${DEPRECATION_WINDOW.days} days later`);
  if (releasesBetween(d.since_version, d.removal_version) < DEPRECATION_WINDOW.releases) {
    out.push(`removal_version is less than ${DEPRECATION_WINDOW.releases} releases later`);
  }
  if (!d.use.trim()) out.push('use must name the replacement');
  return out;
}

/** `Deprecation` and `Sunset` response headers of a deprecated route (RFC 9745: `@<unix seconds>`; RFC 8594). */
export function deprecationHeaders(d: Deprecation): Record<string, string> {
  return {
    deprecation: `@${Math.floor(Date.parse(`${d.since_date}T00:00:00Z`) / 1000)}`,
    sunset: new Date(`${d.removal_date}T00:00:00Z`).toUTCString(),
    ...(d.successor ? { link: `</api/v1${d.successor}>; rel="successor-version"` } : {}),
  };
}

/**
 * Aliases of the integrations migration (task VM-819, SPEC §17.44.8): the old git provider and account CRUD routes and
 * commands stay working, translated to integrations, through the usual window.
 */
export function integrationAlias(use: string, successor?: string): Deprecation {
  return {
    since_version: '0.4.0',
    since_date: '2026-12-06',
    removal_version: '0.6.0',
    removal_date: '2027-02-04',
    use,
    ...(successor ? { successor } : {}),
  };
}
