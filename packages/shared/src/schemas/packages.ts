// Nix packages, master API (SPEC §17.32, task 298).
import { z } from 'zod';
import { Ulid } from './common.js';
import { named } from './registry.js';

const Attr = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127}$/, 'expected a nixpkgs attribute such as ripgrep');

export const PackageNodeState = named(
  'PackageNodeState',
  z.object({
    node_id: Ulid,
    node_name: z.string(),
    /** ok = has every wanted package; pending = some missing (a sync is due or failed); outdated = protocol < 11. */
    state: z.enum(['ok', 'pending', 'offline', 'outdated', 'error']),
    /** Nix installed in the node data dir; null = unknown (offline/outdated/error). */
    bootstrapped: z.boolean().nullable(),
    installed: z.array(z.object({ attr: z.string(), version: z.string().nullable(), revision: z.string().nullable() })),
    missing: z.array(z.string()),
    error: z.string().nullable(),
  }),
  'What one node has of a package list',
);
export type PackageNodeState = z.infer<typeof PackageNodeState>;

/** `GET /packages[?project=]`. */
export const PackagesOverview = named(
  'PackagesOverview',
  z.object({
    scope: z.enum(['shared', 'project']),
    project_id: Ulid.nullable(),
    /** The cluster's nixpkgs commit (config `packages.nixpkgs`) and the channel it follows. */
    nixpkgs: z.string(),
    channel: z.string(),
    pins: z.record(z.string(), z.string()),
    agent_policy: z.enum(['catalog', 'ask', 'allow']),
    /** The scope's list: `packages.shared` (global) or the project's effective `packages.project`. */
    wanted: z.array(z.string()),
    nodes: z.array(PackageNodeState),
  }),
  'A package list (shared or a project) and its state on every node (SPEC §17.32)',
);
export type PackagesOverview = z.infer<typeof PackagesOverview>;

export const PackagesQuery = z.object({ project: z.string().min(1).max(200).optional() });

/** `POST /packages` (add) and `POST /packages/remove`. */
export const PackageChangeRequest = named(
  'PackageChangeRequest',
  z.object({
    attrs: z.array(Attr).min(1).max(100),
    /** Project id or slug; absent = the shared list (every project). */
    project: z.string().min(1).max(200).optional(),
  }),
  'Packages to add to or remove from a list',
);
export type PackageChangeRequest = z.infer<typeof PackageChangeRequest>;

export const PackageChangeResult = named(
  'PackageChangeResult',
  z.object({ scope: z.string(), wanted: z.array(z.string()) }),
  'The list after the change; nodes converge in package_sync jobs',
);
export type PackageChangeResult = z.infer<typeof PackageChangeResult>;

/** `POST /packages/pins`. */
export const PackagePinRequest = named(
  'PackagePinRequest',
  z.object({
    attr: Attr,
    /** nixpkgs commit to keep the package at; null = unpin (follow `packages.nixpkgs`). */
    revision: z
      .string()
      .regex(/^[0-9a-f]{40}$/, 'expected a 40-hex nixpkgs commit')
      .nullable(),
  }),
  'Pin a package to a nixpkgs commit',
);
export type PackagePinRequest = z.infer<typeof PackagePinRequest>;

export const PackagePins = named(
  'PackagePins',
  z.object({ pins: z.record(z.string(), z.string()) }),
  'Pinned packages',
);
export type PackagePins = z.infer<typeof PackagePins>;

/** `POST /packages/sync` and `POST /packages/gc`. */
export const PackageJobRequest = named(
  'PackageJobRequest',
  z.object({ node: z.string().min(1).max(200).optional() }),
  'One node (id or name) or every connected node',
);
export type PackageJobRequest = z.infer<typeof PackageJobRequest>;

export const PackageJobsAccepted = named(
  'PackageJobsAccepted',
  z.object({ job_ids: z.array(Ulid) }),
  'Queued package_sync / package_gc jobs',
);
export type PackageJobsAccepted = z.infer<typeof PackageJobsAccepted>;
