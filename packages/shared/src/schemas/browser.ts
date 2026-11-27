/**
 * Built-in browser sessions on nodes (SPEC §14.1, task 165): a headless Chromium container per project on a node
 * (`vibem.kind=browser`), memory-capped, closed after an idle timeout, optionally with a persistent profile per
 * project. Its DevTools protocol (CDP) is reachable for the owner through the master → node tunnel.
 */
import { z } from 'zod';
import { Timestamp, Ulid } from './common.js';
import { named } from './registry.js';

/** Port of the DevTools protocol inside a browser container. */
export const BROWSER_CDP_PORT = 9222;
/** Tunnel target id of a browser session (`tunnel.open.run_id`, protocol 15): `browser-<session id>`. */
export const browserTarget = (id: string) => `browser-${id}`;
export const BROWSER_TARGET_PATTERN = /^browser-[0-9A-HJKMNP-TV-Z]{26}$/;

export const BrowserSessionSettings = z.object({
  /** Keep cookies and logins in a per-project profile on the node (`browser-profiles/<project>`). */
  persistent: z.boolean().optional(),
  /** Memory cap of the container (default 1024 MB). */
  memory_mb: z.int().min(256).max(16_384).optional(),
  /** Closed after this many minutes without CDP traffic (default 30). */
  idle_minutes: z
    .int()
    .min(1)
    .max(24 * 60)
    .optional(),
});

/** What a node reports about one of its browser sessions. */
export const NodeBrowserSession = named(
  'NodeBrowserSession',
  z.object({
    id: Ulid,
    project_id: Ulid,
    persistent: z.boolean(),
    memory_mb: z.int(),
    idle_minutes: z.int(),
    started_at: Timestamp,
    last_used_at: Timestamp,
    /** `Browser` of CDP `/json/version`, e.g. `HeadlessChrome/146.0.7680.0`. */
    browser: z.string().nullable(),
  }),
);
export type NodeBrowserSession = z.infer<typeof NodeBrowserSession>;

export const BrowserSession = named(
  'BrowserSession',
  NodeBrowserSession.extend({
    node_id: Ulid,
    node_name: z.string(),
    /**
     * The browser's DevTools endpoint through the master (owner auth): `/api/v1/browsers/<id>/cdp` — e.g. Playwright
     * `chromium.connectOverCDP('<master>' + cdp_path, {headers: {authorization}})`; `/json/version` there names the
     * WebSocket through the master too.
     */
    cdp_path: z.string(),
  }),
);
export type BrowserSession = z.infer<typeof BrowserSession>;

export const BrowserOpenRequest = named(
  'BrowserOpenRequest',
  BrowserSessionSettings.extend({
    /** Node name or id; default the first connected node that supports browser sessions. */
    node: z.string().min(1).max(200).optional(),
  }),
);
export type BrowserOpenRequest = z.infer<typeof BrowserOpenRequest>;
