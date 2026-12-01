# VM-248 — Container registry pages (design proposal)

A design from scratch for the registry work of VM-118: the setting (VM-206), images going through the registry (VM-208),
the node image per architecture (VM-207) and the cleanup and usage (VM-209). VM-206 and VM-209 build it once the owner
approves this proposal. No product code changes in this task.

## Intent
- **A setting like the others.** Registry is one more settings section. Each field is a `SettingField` row (label + key,
  the control, the provenance badge); the project override uses the same "inherited from platform → / overridden here ·
  Reset" language as Project › Settings › General. Nothing new to learn.
- **Controls sized to their content, as the real UI sizes them.** The Kind switcher is a `Segmented` exactly as wide as
  None · Gitea · External. Inputs have fixed widths like the Notifications page: URL 370 px, namespace and username
  260 px, the secret field 370 px. Selects are as wide as their value. Nothing stretches across the card. I compared
  the artboards with screenshots of the running app's Settings › Git, General and Notifications pages and with Project
  › Settings, at 1280 and 390 px, from a seeded master on test port 3113.
- **Test tells you what to fix.** Test runs login → push → pull of a 1 KB image through a node you pick. The result
  lists the three steps with ✓ / ✕ / – (the `DnsCheckResult` pattern), a one-line fix for the failing step, and a
  verdict pill. The same pill stays in the card header as the registry's state until the settings change.
- **Nothing destructive without the owner.** The scheduled cleanup only ever keeps current + previous of each image.
  Anything beyond that goes through Prune… with a preview and a danger button that names the count.

## Placement (and why)
| What | Where | Why |
|---|---|---|
| Registry setting (global) | **Settings › Registry**, a new sub-nav item right after Git | Gitea kind uses the Git providers set up one item above. The setting is platform-wide, owner-only. |
| Project override | **Project › Settings › Registry**, between Packages and Secrets | Project overrides live in Project › Settings. The Registry section also shows a link to the project's images. |
| Usage per project, cleanup schedule, last result, Prune… | **Settings › Registry › Usage and cleanup** card | VM-118/VM-209 say "the Resources page", but the product has no platform Resources page; the node pages are per node, while the registry is shared by all nodes. Next to the setting, the owner sees in one place what the registry costs and what the cleanup did. *(Open question 1.)* |
| A project's registry images (run image, environment-deploy images), versions, current/previous | **Project › Containers**, a new "Registry images" card above the local images (renamed "Images on nodes") | That tab is already where a project's containers and images live, along with their delete and prune actions. A second place for images would split the picture. |
| Platform node images (`vibemachine` per arch, VM-207) | **Settings › Registry › Node images** card | They belong to no project and matter when machines join. Nodes › Add node should show one status line that links here ("amd64 image: missing → Registry"); that line is not drawn. *(Open question 2.)* |

## Artboards
Each file is standalone HTML (`artboards.css` next to it) and responsive: one file serves as both the 1280 px and the
390 px artboard. `build.py` regenerates all of them. Fonts come from the repo's bundled `@fontsource-variable`
packages after `pnpm install`; without those it uses system fonts.

| File | Screen · state |
|---|---|
| `01-registry-none.html` | Settings › Registry, nothing configured (default `none`): "What a registry adds" explainer; Usage card explains that nothing is stored |
| `02-registry-gitea.html` | Kind Gitea: provider select, namespace (empty = each project's repo owner), packages token (stored in vault), image naming preview, Test **ok**; Usage and cleanup; Node images with amd64 **missing** |
| `03-registry-external.html` | Kind External, editing: URL, namespace, username, inline secret ("Paste value / Use existing secret"), Test **running**, Save bar with 5 changes |
| `04-test-states.html` | Specimen sheet of the Test part: **running, ok, login failed, push denied, unreachable** |
| `05-usage-long.html` | Usage and cleanup with a long list (20 projects, long Latin/Cyrillic names truncated, Show all 21), last cleanup **failed**, archived project beyond the policy |
| `06-prune-confirm.html` | Prune beyond the policy: dialog with a checklist (archived projects preselected; previous versions unchecked, with their rollback role), "frees ≈", danger "Delete 3 versions" (runs as a job) |
| `07-project-inherited.html` | Project › Settings › Registry inheriting the platform value: "inherited from platform →", GLOBAL badges, "Override for this project", Test, link to the project's images |
| `08-project-override.html` | Project override to External: "overridden here", PROJECT badges, Reset per row, platform values struck through, Reset to platform, Test **push denied** |
| `09-project-images.html` | Project › Containers: Registry images grouped by image (run image, environment prod/dev) with current/previous, arch, size, built on, pushed, pulled on; Images on nodes below |
| `10-loading-error.html` | Loading (skeleton rows) and error (usage measurement failed: inline red notice + Retry, last known values greyed) |
| `11-credentials-missing.html` | Gitea configured but the vault secret is gone: red header pill, "missing from the vault", notice on what stops working, Test disabled |

Phone (390 px): no sidebar, bottom tab bar, the settings sub-nav becomes the scrolling row that Settings already uses,
`SettingField` rows stack (label + badges, then the control), tables become stacked rows, 44 px controls, and the
dialog takes the full width.

## Components
**Reused:** `SettingsSubNav`, `Card`/`CardHeader`, `SettingField` row (label + key + help, control, `ProvenanceBadge`,
Reset, struck-through lower value, "overridden here" / "inherited from platform →"), `Segmented`, `SecretField` (Paste
value / Use existing secret, "Stored in vault as … · used by …", "missing from the vault"), `Button` (primary / secondary /
danger / square), `Pill`, `Tag`, `MiniMeter`, `Dialog`, the save bar, `Note`, the `DnsCheckResult` row pattern, the
`ContainerTable` group header rows, `StaleMeters`-style greying for last known values.

**New (small):**
- `RegistryTest`: Test button + node select + the three-step result list + verdict pill.
- `RegistryUsageTable`: per-project rows with images, versions and a size `MiniMeter`, plus a "beyond policy" pill.
- `NodeImageRow`: per-arch state (current / missing) with Build on <node>.
- `PruneRegistryDialog`: the `PrunePreview` pattern with grouped checklists.

## Behaviour notes for the implementation
- Credentials appear only as vault secret names. The value field is write-only; a pasted value is stored in the vault
  (inline secrets, VM-66).
- Test uses the **saved** values. With unsaved changes the button reads "Save and test" (not drawn).
- Test pills: `running` blue, `ok` green, `login failed` / `push denied` / `unreachable` red, `not tested` / `not used`
  tx3, `credentials missing` red.
- A project override moves only that project's new images. The node image always stays in the platform registry.
- Cleanup: a schedule select (`registry.cleanup.schedule`, default daily 03:30) plus Run now. The fixed policy keeps
  current + previous per image. Versions used by a running container are never deleted.

## Open questions for the owner
1. **Usage on Settings › Registry instead of a "Resources page"?** The product has no platform-wide Resources page.
   (a) keep it on Settings › Registry (proposed) · (b) build a new top-level Resources page (registry, disk, node
   stores) · (c) Nodes page summary.
2. **Node images placement:** (a) Settings › Registry card plus a status line in Nodes › Add node (proposed) · (b) a
   section on the Nodes page.
3. **External registry username:** most OCI registries need a username next to the token (GHCR, Docker Hub). Is a
   plain `registry.username` field OK (proposed), or should the username live in the vault together with the token?
4. **Gitea namespace default:** empty = each project's repo owner/org (VM-118). Should a single org for all images
   (e.g. `vibemachine`) be the default instead?
5. **Who may Prune beyond the policy:** owner only (proposed), or also the global controller after an inbox approval?
