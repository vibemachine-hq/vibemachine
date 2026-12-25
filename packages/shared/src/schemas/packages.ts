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
    /** Why the node could not be asked (error), or why its last sync failed as a whole (pending, VM-3023). */
    error: z.string().nullable(),
    /** Checks of custom catalog entries (`tools.custom.<name>.smoke`) that failed there, with their output (VM-2844). */
    failed_checks: z
      .array(z.object({ attr: z.string(), command: z.string(), output: z.string(), at: z.string() }))
      .optional(),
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

const InstalledPackage = z.object({
  attr: z.string(),
  version: z.string().nullable(),
  revision: z.string().nullable(),
});

/** One Nix profile on a node (VM-1267): the every-node (shared) profile or a project's. */
export const NodeNixProfile = named(
  'NodeNixProfile',
  z.object({
    scope: z.enum(['shared', 'project']),
    /** null for the shared profile. */
    project_id: z.string().nullable(),
    /** Name and slug of the project; null for the shared profile and for a profile of a project the master no longer has. */
    project_name: z.string().nullable(),
    project_slug: z.string().nullable(),
    /** The profile's current generation on the node; null = none yet (or a node older than VM-1267). */
    generation: z.number().int().nullable(),
    /**
     * ok = holds every wanted package; pending = some are missing and the last converge did not fail on them (a sync
     * is due or running); failed = the last converge failed on a wanted package; stale = holds packages nothing wants
     * any more (the next sync empties it).
     */
    state: z.enum(['ok', 'pending', 'failed', 'stale']),
    /** What the lists want in this profile (attributes, without pins). */
    wanted: z.array(z.string()),
    installed: z.array(InstalledPackage),
    missing: z.array(z.string()),
    /** What the last converge of the profile failed to install or remove, with the last lines of Nix's output. */
    failed: z.array(z.object({ attr: z.string(), error: z.string(), log: z.string(), at: z.string() })),
  }),
  'A Nix profile on a node and how it matches its list',
);
export type NodeNixProfile = z.infer<typeof NodeNixProfile>;

/** `GET /nodes/:id/packages` (VM-1267). */
export const NodeNixProfiles = named(
  'NodeNixProfiles',
  z.object({
    node_id: Ulid,
    node_name: z.string(),
    /** ok = the node answered; offline / outdated (protocol < 11) / error = profiles are empty and `error` says why. */
    state: z.enum(['ok', 'offline', 'outdated', 'error']),
    /** Nix installed in the node data dir; null = unknown. */
    bootstrapped: z.boolean().nullable(),
    error: z.string().nullable(),
    /** The cluster's nixpkgs commit. */
    nixpkgs: z.string(),
    /** The node's newest `package_sync` job (running, queued or ended), null = none yet. */
    sync: z
      .object({
        job_id: z.string(),
        status: z.string(),
        created_at: z.string(),
        ended_at: z.string().nullable(),
      })
      .nullable(),
    /** The shared profile first, then project profiles by project name. */
    profiles: z.array(NodeNixProfile),
  }),
  'Every Nix profile on one node (shared and per project): generation, versions, missing and failed packages',
);
export type NodeNixProfiles = z.infer<typeof NodeNixProfiles>;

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

/** `GET /packages/search?q=` (task 304). */
export const PackageSearchQuery = z.object({
  q: z.string().min(1).max(100),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

export const PackageSearchResult = named(
  'PackageSearchResult',
  z.object({
    revision: z.string(),
    items: z.array(z.object({ attr: z.string(), version: z.string(), description: z.string() })),
  }),
  'nixpkgs packages of the cluster revision matching a query (attribute, then description)',
);
export type PackageSearchResult = z.infer<typeof PackageSearchResult>;

/** `POST /packages/nixpkgs/preview`. */
export const NixpkgsPreviewRequest = named(
  'NixpkgsPreviewRequest',
  z.object({
    channel: z
      .string()
      .regex(/^(nixos|nixpkgs)-[a-z0-9.-]{1,40}$/)
      .optional(),
  }),
  'Channel to compare with (default config packages.channel)',
);
export type NixpkgsPreviewRequest = z.infer<typeof NixpkgsPreviewRequest>;

export const NixpkgsPreviewAccepted = named(
  'NixpkgsPreviewAccepted',
  z.object({ job_id: Ulid }),
  'The nixpkgs_preview job; its result is {channel, from, to, changes[{attr, from, to, scopes[]}], unchanged}',
);
export type NixpkgsPreviewAccepted = z.infer<typeof NixpkgsPreviewAccepted>;

/** `POST /packages/nixpkgs`. */
export const NixpkgsRevisionRequest = named(
  'NixpkgsRevisionRequest',
  z.object({ revision: z.string().regex(/^[0-9a-f]{40}$/, 'expected a 40-hex nixpkgs commit') }),
  'The nixpkgs commit every node installs from',
);
export type NixpkgsRevisionRequest = z.infer<typeof NixpkgsRevisionRequest>;

export const NixpkgsRevisionChanged = named(
  'NixpkgsRevisionChanged',
  z.object({ nixpkgs: z.string(), previous: z.string() }),
  'New and previous cluster nixpkgs commit',
);
export type NixpkgsRevisionChanged = z.infer<typeof NixpkgsRevisionChanged>;

/** `POST /packages/requests` (task 305): an agent asks for packages for its project. */
export const PackageRequest = named(
  'PackageRequest',
  z.object({
    attrs: z.array(Attr).min(1).max(50),
    /** Owner and global controller tokens name the project; run/project tokens use their own. */
    project: z.string().min(1).max(200).optional(),
    /** Why (shown in the approval item). */
    reason: z.string().max(1000).optional(),
  }),
  'Packages an agent needs; installed at once or after owner approval (tools.agent_policy)',
);
export type PackageRequest = z.infer<typeof PackageRequest>;

export const PackageRequestResult = named(
  'PackageRequestResult',
  z.object({
    status: z.enum(['listed', 'installing', 'pending_approval']),
    project: z.string(),
    attrs: z.array(z.string()),
    approval_id: Ulid.nullable(),
  }),
  'listed = already on a list; installing = added (nodes converge); pending_approval = an approval inbox item',
);
export type PackageRequestResult = z.infer<typeof PackageRequestResult>;

/** `GET /packages/requests/state?attrs=a,b&approval=&project=`. */
export const PackageRequestStateQuery = z.object({
  attrs: z
    .string()
    .min(1)
    .max(2000)
    .transform((s) => s.split(',').filter(Boolean)),
  approval: Ulid.optional(),
  project: z.string().min(1).max(200).optional(),
});

export const PackageRequestState = named(
  'PackageRequestState',
  z.object({
    state: z.enum(['pending_approval', 'rejected', 'installing', 'installed', 'failed']),
    missing: z.array(z.string()),
    error: z.string().nullable(),
  }),
  "Requested packages on the requesting run's node (else every connected node)",
);
export type PackageRequestState = z.infer<typeof PackageRequestState>;

// Tool lists (SPEC §17.32.1, task VM-872): the only lists owners and agents edit; Nix profiles are derived from them.

/** A catalog name, a nixpkgs attribute or `nix:<attr>` (what a caller types into a tool list). */
const ToolListItem = z
  .string()
  .min(1)
  .max(132)
  .regex(/^(?:nix:)?[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127}$/, 'expected a catalog tool, a nixpkgs attribute or nix:<attr>');

export const ToolListQuery = z.object({ project: z.string().min(1).max(200).optional() });

export const ToolListEntry = named(
  'ToolListEntry',
  z.object({
    /** As stored: a catalog name or `nix:<attr>`. */
    entry: z.string(),
    source: z.enum(['tool', 'nix', 'mcp', 'image', 'unknown']),
    /** The nixpkgs attribute of a `nix` entry, else null. */
    attr: z.string().nullable(),
    /** In the catalog (seed or custom); false for `nix:<attr>` and unknown names. */
    catalog: z.boolean(),
    custom: z.boolean(),
    category: z.string().nullable(),
    description: z.string().nullable(),
  }),
  'One entry of a tool list',
);
export type ToolListEntry = z.infer<typeof ToolListEntry>;

export const ToolList = named(
  'ToolList',
  z.object({
    /** global = `tools.preinstall` (every node); project = the project's effective `tools.project`. */
    scope: z.enum(['global', 'project']),
    project_id: Ulid.nullable(),
    entries: z.array(ToolListEntry),
    /** Custom catalog entries this change created (owner and global controller adds of non-catalog packages). */
    custom_added: z.array(z.string()),
  }),
  'A tool list (SPEC §17.32.1); per-node state: GET /packages (Nix) and GET /nodes/:id/tools',
);
export type ToolList = z.infer<typeof ToolList>;

export const ToolListChange = named(
  'ToolListChange',
  z.object({
    add: z.array(ToolListItem).max(100).optional(),
    remove: z.array(ToolListItem).max(100).optional(),
    /** Project id or slug; absent = the global list (project controllers: their own project). */
    project: z.string().min(1).max(200).optional(),
  }),
  'Entries to add to or remove from a tool list',
);
export type ToolListChange = z.infer<typeof ToolListChange>;

/** `POST /tools/migrate` (SPEC §17.32.1, task VM-873). */
export const ToolMigrationRequest = named(
  'ToolMigrationRequest',
  z.object({ dry_run: z.boolean().default(true) }),
  'Move packages.shared/project into the tool lists; dry_run (default) only reports',
);
export type ToolMigrationRequest = z.infer<typeof ToolMigrationRequest>;

export const ToolMigration = named(
  'ToolMigration',
  z.object({
    dry_run: z.boolean(),
    applied: z.boolean(),
    /** Per changed layer: the touched keys before and after (`tools.preinstall`, `packages.shared`, …). */
    layers: z.array(
      z.object({
        layer: z.enum(['global', 'project']),
        project_id: Ulid.nullable(),
        project: z.string().nullable(),
        before: z.record(z.string(), z.unknown()),
        after: z.record(z.string(), z.unknown()),
      }),
    ),
    /** Derived Nix profiles per node (node_id null = the cluster view): apply refuses when any `lost` is not empty. */
    profiles: z.array(
      z.object({
        node_id: Ulid.nullable(),
        node_name: z.string().nullable(),
        scope: z.enum(['shared', 'project']),
        project_id: Ulid.nullable(),
        before: z.array(z.string()),
        after: z.array(z.string()),
        lost: z.array(z.string()),
      }),
    ),
    /** Custom catalog entries created for packages.shared attributes outside the catalog. */
    custom_added: z.array(z.string()),
  }),
  'The package-list migration: config diff per layer and derived profiles before/after',
);
export type ToolMigration = z.infer<typeof ToolMigration>;
