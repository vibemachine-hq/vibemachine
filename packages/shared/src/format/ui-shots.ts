/**
 * Before/after screenshots of UI work (task VM-1777). A run that changes a web UI attaches screenshots of the affected
 * screens named `ui-<phase>-<width>-<screen>.<ext>` (`--shot`, `--width` and `--screen` of `vibem artifact add`):
 * `before` = the merge target before the change, `after` = the dev run's result, `test` = the test run's own after
 * shot when it verifies. A link to try the change is the artifact `ui-preview.url` (its content is the URL; `vibem
 * artifact preview`). The task page and the review card pair them by screen and width. Zod-free: the CLI uses it
 * through `@vibem/shared/light`.
 */

export const UI_SHOT_PHASES = ['before', 'after', 'test'] as const;
export type UiShotPhase = (typeof UI_SHOT_PHASES)[number];
/** The widths the prompt asks for: desktop and phone. */
export const UI_SHOT_WIDTHS = [1280, 390] as const;
/** Name of the artifact holding a preview link (content = the URL). */
export const UI_PREVIEW_ARTIFACT = 'ui-preview.url';

export interface UiShot {
  phase: UiShotPhase;
  width: number;
  /** Screen slug (`board`, `task-drawer`, …). */
  screen: string;
}

const NAME = /^ui-(before|after|test)-(\d{2,5})-([a-z0-9][a-z0-9-]{0,80})\.(png|jpe?g|webp|gif)$/i;

/** Lower-case slug of a screen name (`Task drawer` → `task-drawer`); empty when nothing is left. */
export function uiScreenSlug(screen: string): string {
  return screen
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/, '');
}

/** The artifact name of a shot; `ext` is the file's extension (default png). */
export function uiShotName(shot: UiShot, ext = 'png'): string {
  return `ui-${shot.phase}-${shot.width}-${uiScreenSlug(shot.screen) || 'screen'}.${ext.toLowerCase()}`;
}

/** The shot an artifact name describes, or null for any other name. */
export function parseUiShot(name: string): UiShot | null {
  const m = NAME.exec(name);
  if (!m) return null;
  return { phase: m[1]!.toLowerCase() as UiShotPhase, width: Number(m[2]), screen: m[3]!.toLowerCase() };
}

/** One screen at one width: its before shot, the dev run's after shot and the test run's, newest of each. */
export interface UiShotPair<T> {
  screen: string;
  width: number;
  before: T | null;
  after: T | null;
  test: T | null;
}

/**
 * Pairs a task's shot artifacts by screen and width (newest artifact per phase wins: a later run re-shoots), screens
 * in name order, desktop before phone within a screen. Artifacts whose name is no shot are ignored.
 */
export function pairUiShots<T extends { name: string; created_at: string }>(items: readonly T[]): UiShotPair<T>[] {
  const pairs = new Map<string, UiShotPair<T>>();
  for (const a of items) {
    const shot = parseUiShot(a.name);
    if (!shot) continue;
    const key = `${shot.screen}\u0000${shot.width}`;
    const pair = pairs.get(key) ?? { screen: shot.screen, width: shot.width, before: null, after: null, test: null };
    const had = pair[shot.phase];
    if (!had || had.created_at <= a.created_at) pair[shot.phase] = a;
    pairs.set(key, pair);
  }
  return [...pairs.values()].sort((a, b) => a.screen.localeCompare(b.screen) || b.width - a.width);
}

/** Only http(s) URLs make a preview link (the content is untrusted run output). */
export function uiPreviewUrl(text: string): string | null {
  const url = text.trim().split(/\s+/)[0] ?? '';
  return /^https?:\/\/[^\s"'<>]+$/i.test(url) && url.length <= 2000 ? url : null;
}

const UI_EXT = /\.(tsx|jsx|vue|svelte|astro|css|scss|sass|less|styl|html?|hbs|ejs|erb|twig|liquid)$/i;
const UI_DIR = /(^|\/)(web|ui|frontend|client|components|pages|views|layouts|styles|templates|app\/routes)\//i;
const NOT_UI = /(^|\/)(e2e|__snapshots__|test|tests|__tests__|docs)\/|\.(test|spec|stories)\.[a-z]+$|\.(md|snap)$/i;

/**
 * Whether a changed path is web UI code (a component, page, style or template): the prompt asks for before/after
 * screenshots only when a task's diff has one. Tests, snapshots and docs are not UI changes.
 */
export function isUiPath(path: string): boolean {
  if (NOT_UI.test(path)) return false;
  return UI_EXT.test(path) || (UI_DIR.test(path) && /\.(ts|js|mjs|svg)$/i.test(path));
}

/** The UI paths of a diff's changed files. */
export function uiPaths(paths: readonly string[]): string[] {
  return paths.filter(isUiPath);
}
