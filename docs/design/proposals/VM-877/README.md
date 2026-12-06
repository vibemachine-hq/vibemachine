# VM-877 — One Tools section (design proposal)

Design for VM-875 (parent VM-865, owner request 2026-12-06): **Settings → Tools** and **Settings → Packages** become one
**Tools** section: one global page, a project page, and a Tools tab on the node page. Nix is still the install
machinery, but it moves to **Tools → Advanced (Nix)**. The data model is the contract in SPEC §17.32.1 (VM-871/872/873):
`tools.preinstall` (every node), `tools.project` (per project), `tools.custom`, `tools.exclude.<node>`,
`tools.policy`, `tools.pins` / `packages.pins`, `tools.agent_policy`, `packages.catalog` (agent allowlist),
`packages.nixpkgs` / `channel`, `package_sync` / `package_gc`, `POST /tools/list`, `POST /tools/migrate`. This task
changes no product code.

## Intent
- **One list, one switch.** Every catalog row has one control. On the global page that is *Preinstall*: the switch
  is on for **every node**, and off means **on demand**. On a project page the control is *Add* / *added ✕*. It
  doesn't matter whether a tool installs from the node's tool dir or from Nix: the row only shows its source as a
  small tag (`tool`, `nix`, `mcp`, `image`).
- **The catalog first, then any package.** The catalog sits on top, grouped by category (the order the setup
  wizard and today's Tools page use). Below it, **Add any package** searches nixpkgs. When you add a package that is
  not in the catalog, it becomes a **Custom** catalog entry (owner) or a `nix:<attr>` entry (controller or agent).
  The search result says so, and the new row appears in the catalog's Custom group with a `new` pill.
- **The version on every node at a glance.** Each row shows a `NodeVersions` cell: the version plus one 9 px dot per
  node (green installed, blue installing, red failed, hollow not on that node, struck excluded). Mixed versions read
  "2 versions" in yellow, and a failure reads "failed on pi4-builder" in red. For the whole matrix, the catalog has a
  **List · By node** `Segmented` that switches to the `VersionMatrix` with the update policy and pin per tool.
- **Details in a drawer, not in the row.** A click on a row opens a 400 px `ToolDrawer` (a full-screen sheet on
  phones) with:
  - About;
  - Install (every node / on demand, plus a node checklist for `tools.exclude`);
  - Versions on nodes (with Roll back / Retry / Job);
  - Updates (policy auto / notify / manual for `tool` and `mcp` entries; Nix entries move with the nixpkgs revision);
  - Pin (a version for tools, a nixpkgs commit for Nix packages);
  - Used by (project lists and project pins);
  - Remove (custom entries only).
- **What needs the owner stays on top.** Agent requests (accent `ToolRequestCard`s: Approve / Reject) and updates
  held by the `notify` policy (`ToolUpdateRow`: Install / Skip) come first on the Tools tab. On a project page, only
  that project's requests show.
- **Edits are staged.** The switches and Add buttons stage changes into the existing sticky Save bar ("Save · 2
  changes — … go to every node; nodes install them at the next sync, running sessions are not touched"). Settings ›
  General and the old Tools page work the same way. Approving a request, updating a tool and Nix actions (sync, gc,
  nixpkgs update) act at once, because each one is a job or answers an inbox item.
- **Nix is machinery.** Advanced (Nix) keeps the revision (`RevisionChip` + Update… with a version diff), the
  channel, store and sync per node, pins, the agent allowlist and the recent Nix jobs. It also holds the one-time
  **migration** banner (VM-873 dry run → apply).

## Placement
| What | Where | Why |
|---|---|---|
| Global list, catalog, add any package, requests, updates | **Settings › Tools** (sub-tab *Tools*) | Replaces Settings › Tools and › Packages. `?section=packages` → `?section=tools&view=nix`. |
| Every project's list on one screen | **Settings › Tools** (sub-tab *Projects*) | The owner's "project tab": an overview of what each project adds (`nix:` chips, open requests), with Edit → the project page. It also holds the global-layer default of `tools.project`. |
| Machinery | **Settings › Tools** (sub-tab *Advanced (Nix)*) | SPEC §17.32.1 "Tools → Advanced (Nix)". |
| A project's own list | **Project › Settings › Tools** (replaces *Packages* in the project sub-nav, same position) | Project overrides live in Project › Settings. `?section=packages` redirects here. |
| One node's tools and Nix profiles | **Nodes › node › Tools** (new `NodeTabs` entry after *Devices & GPUs*, count + red dot on failures) | SPEC §17.32.1 "the node page's tools tab". The Packages card leaves the node Overview, which keeps a one-line summary linking here (not drawn). |

The sub-tabs are the `SubTabs` pill tabs (DESIGN §4). Their URLs are `/settings?section=tools`, `&view=projects` and
`&view=nix`; the drawer opens at `&tool=<name>`.

## Artboards
Each file is standalone HTML: CSS inlined, system fonts, no script, no network. The same file is the 1280 px and
the 390 px artboard. `build.py` writes them all (`python3 docs/design/proposals/VM-877/build.py`) from `kit.css` (the
VM-248 kit: product tokens and control sizes) and `tools.css` (this design's components). In the artboards, the Save
bar, the phone tab bar, drawers and dialogs are drawn at the end of the page or over the whole page, so a full-page
screenshot shows them. In the app the Save bar is sticky, the tab bar is fixed and overlays are fixed to the
viewport. On phones, the project and node tab rows are drawn scrolled to the active tab.

| File | Screen · state |
|---|---|
| `01-tools.html` | Settings › Tools, filled: 2 agent requests (one from a project with a Cyrillic name), a `notify` update for codex, the catalog by category (long descriptions, a failed install, an on-demand tool installed on one node, a pinned Nix package, the Custom group with a new unsaved entry), Add any package with results (added / Add ▾), the Save bar with 2 changes |
| `02-by-node.html` | The catalog's **By node** view: `VersionMatrix` tool × node (pending update yellow, failed red, installing, missing —), policy select for `tool`/`mcp` entries, "with nixpkgs" for Nix, pin column (a project pin shows as `Shop: 1.64.1`). Phone: the table scrolls inside its card |
| `03-drawer-tool.html` | `ToolDrawer` for `claude` (a `tool` entry): install every node + node checklist, versions per node with Roll back, newest version + Check now, policy Auto, pin by version, a project pin linked |
| `04-drawer-custom-nix.html` | `ToolDrawer` for a custom Nix entry with a long name: nixpkgs attr, category select, on demand + the project lists that add it (long Cyrillic name truncated), installing on one node, the "moves with nixpkgs" note, pinned at a commit with Unpin, Remove from catalog… |
| `05-add-package-states.html` | Add any package: searching · catalog matches ("in catalog", "On every node") next to an outside package · the **Add ▾** menu (every node, or a project's list) · no results · nixpkgs index not built yet (Sync now) · search error (Retry) |
| `06-page-states.html` | Loading (skeleton rows) · error (inline, Retry) · empty "nothing on every node" (preinstall the recommended set) · no ready node (versions —, Check for updates disabled with the reason) |
| `07-projects.html` | Sub-tab *Projects*: one row per project (its entries as chips, open requests, Edit →), a project with nothing added, long names truncated; the global default of `tools.project` |
| `08-project-tools.html` | Project › Settings › Tools (Shop): a pending request, **This project's tools** (a tool installed before a run, a custom Nix entry, `nix:` entries from an approved request and the controller, a project pin), From the platform (chips + project pins), Add from the catalog (every node / added ✕ / Add), Add any package, Agent requests policy (owner-only, inherited) |
| `09-project-empty-long.html` | Project with a very long Cyrillic name: nothing added (empty state with the `vibem tool add` hint), search results with a long description, the policy overridden here |
| `10-advanced-nix.html` | Advanced (Nix): migration banner, nixpkgs revision + Update… + channel, store and sync per node (meter, every-node profile state, project profiles, Sync, ⋮), pinned packages, agent allowlist chips, recent Nix jobs |
| `11-dialog-update-nixpkgs.html` | Update nixpkgs: revision → revision, the version diff of the packages on your lists, pinned ones that stay, download size, "running sessions keep the old store paths" |
| `12-dialog-gc.html` | Collect garbage: per-node checklist with what goes and ≈ size, a node skipped while syncing, "frees ≈ 6.7 GB · runs as 2 jobs" |
| `13-dialog-migrate.html` | Migration dry run (VM-873): per-layer diff (platform `packages.shared` → `tools.preinstall` with new custom entries; projects' `packages.project` → `tools.project`), legacy keys removed after apply, "No node loses a package" check, Apply migration |
| `14-dialog-remove-custom.html` | Remove a custom entry: the project lists and the pin it is removed from, what happens on nodes and to running sessions, a danger button naming the tool |
| `15-node-tools.html` | Nodes › pi4-builder › **Tools**: summary line, a failed row (red edge, reason, Retry / Logs), rows grouped *Every node* / *Project lists* / *Skipped on this node* (Include), policy and pin in the From column, Roll back / Update; **Nix on this node**: store meter, the every-node profile and each project profile with state and generation, Sync now / Collect garbage… |
| `16-node-unreachable.html` | The same tab with the node unreachable: red banner, last-known values greyed, actions disabled |

Phone (390 px): no sidebar, a bottom tab bar, the settings sub-nav and the sub-tabs as horizontally scrolling rows,
44 px controls. Catalog rows stack: name and pills, the description (2 lines), then a meta line with source,
`NodeVersions` and size, with the switch at the top right. Request and update cards put their buttons at full width
below the text. The drawer becomes a full-screen sheet. Dialogs take the full width. No artboard scrolls
horizontally. Only the `VersionMatrix` scrolls, inside its own card.

## Components
**Reused:** `SettingsSubNav`, `SubTabs`, `Card`/`CardHeader`, `Chip`, `Segmented`, `Switch`, `Button` (primary /
secondary / danger / icon), `Pill`, `Tag`, `ProvenanceBadge`, `SettingField` row (inherited from platform → /
overridden here), `NodeStatusDots`, `VersionMatrix`, `RevisionChip`, `ApprovalCard` pattern, `Drawer`, `Dialog`,
`JobRow`, `PrunePreview` pattern (GC dialog), `DiffBlock` colours (migration and update diffs), the Save bar,
`StateBanner` (node unreachable), `NodeHeader`/`NodeTabs`, `ProjectTabs`, skeleton rows.

**New:**
- `ToolRow`: one catalog/list row (name + ★ + pills, description, source `Tag`, `NodeVersions`, size, the
  control: preinstall `Switch` with "every node / on demand", or Add / added ✕ on a project page). Accent left edge
  for staged changes, accent tint for the row whose drawer is open.
- `NodeVersions`: version text + `NodeStatusDots`, collapsed into "2 versions" / "failed on <node>" / "on demand".
- `ToolDrawer`: the per-tool drawer described above (sections About, Install, Versions on nodes, Updates, Pin, Used
  by).
- `ToolRequestCard`: an agent request (package, version, size, source, quoted reason, project · run · task, why it
  asks, Approve / Reject).
- `ToolUpdateRow`: a held update (from → to, policy, smoke-test line, Install on n nodes / Skip version).
- `NixSearch` + `NixResultRow`: the nixpkgs search box (with the revision chip) and result rows (attr, "in catalog"
  / "new custom entry" pill, version, size, Add ▾ split button with the every node / project menu, or "Added" +
  Undo).
- `NodeToolTable`: the node tab's grouped rows (tool, source, version, state pill, from, actions).
- `NixProfileRow` and `StoreRow`: per-profile and per-node state on the node tab and Advanced (Nix).

## Behaviour notes for the implementation
- **What the switch writes.** On the global page it writes `tools.preinstall`. On a project page, Add / ✕ writes the
  project's `tools.project`, through `POST /tools/list` so that a nixpkgs attribute resolves to a catalog name, a new
  custom entry or `nix:<attr>`. Until VM-896, a project list takes Nix entries only: the Add button of `tool`/`mcp`
  rows on a project page is disabled with the tooltip "Tools and MCP servers: tools.require until VM-896" (not
  drawn; the artboards show the target).
- **Every node vs on demand.** Off on the global page means: not preinstalled. A `tool` entry installs on its node
  the first time a run needs it (provider CLIs, `tools.require`, the project list). A Nix entry is available only to
  projects that list it or to runs whose request was approved. The drawer's hint says this per source.
- **Pins.** A tool pin writes `tools.pins.<name>` (a version); a Nix pin writes `packages.pins.<attr>` (a nixpkgs
  commit, "Pin at current revision"). Project pins live in the project layer and show as "Shop pins 2.1.318" in the
  drawer, as `Shop: 1.64.1` in the matrix and as a pill in the project list.
- **Per-node state** comes from `GET /tools/list` (per-node state is planned there by SPEC §17.32.1), today from
  `GET /packages` + `GET /nodes/:id/tools`. Dots and versions update live; rows never reorder under the cursor.
- **Counts on chips:** All · On every node · ★ Recommended · Updates (yellow) · Problems (red) · Custom. The filter
  box filters the catalog, and when nothing in the catalog matches it offers "Search nixpkgs for '<text>'" (the box
  below, prefilled).
- **Agent request policy.** `tools.agent_policy` values are `catalog | ask | allow`, labelled **Allowlist · Ask ·
  Allow** in the UI: "catalog" reads as the tool catalog, but the value means the agent allowlist
  (`packages.catalog`, kept separate by SPEC §17.32.1). Owner-only, as today.
- **Redirects.** `/settings?section=packages` → `/settings?section=tools&view=nix`, and
  `/projects/:slug/settings?section=packages` → `…?section=tools`. The command palette and settings search index
  the new names.
- **Light theme.** Only dark is drawn. Every colour is a DESIGN.md token, so the light theme follows without new
  values.

## Open questions for the owner
1. **The "project tab".** I read it as two places: Project › Settings › Tools (where a project's list is edited) and
   a *Projects* sub-tab on the global Tools page (an overview of every project's list). Is the overview wanted, or
   is the project page enough? (Default: both, as drawn.)
2. **Staged vs immediate.** Switches and Add buttons stage into the Save bar, like every other settings page. Should
   adding a package from the search apply at once instead, since the owner usually wants it now? (Default: staged.)
3. **Policy label.** Show `tools.agent_policy: catalog` as **Allowlist** in the UI (proposed, to avoid confusion
   with the tool catalog), or keep the word "catalog"?
4. **Node Overview.** Keep a one-line Tools summary on the node Overview ("42 tools · 1 failed → Tools"), or drop the
   Packages card there completely? (Default: one line.)
