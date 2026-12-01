# VM-219 — Container registry pages (design proposal)

Design for the registry work of VM-118 (setting VM-206, images through the registry VM-208, cleanup and usage
VM-209, node image per architecture VM-207). The implementation tasks start after the owner approves this proposal
and follow it; `docs/DESIGN.md` wins on tokens and components where this file is silent.

Open the artboards directly in a browser (`file://…/01-settings-none.html`): plain HTML + `artboards.css`, no
artifact runtime, no scripts. `generate.py` rebuilds them (run from the repo root). Every artboard was checked at
1280 and 390 px (screenshots are run artifacts of VM-219). On phones the save bar and the bottom tab bar are drawn
at the end of the page so full-page screenshots stay readable; in the app both stay pinned to the bottom.

## Intent
- One place to say where images live: **Settings → Registry** (new sub-nav entry after Git provider), with a project
  override in **Project → Settings → Registry** like every other setting (provenance badges, Reset, the platform
  value struck through).
- The default (`none`) is a real choice, not an error: the empty state explains what a registry adds and offers the
  Gitea registry first (no extra service, owner decision 2026-11-29).
- Credentials are only ever vault references (`{{secret:NAME}}`); a pasted token goes straight to the vault, as in
  the other secret fields. The Test proves login + push + pull through a real node and says what to fix.
- Registry usage and cleanup sit with the registry setting (Settings → Registry → **Usage**), the images of one
  project in that project's **Containers** tab (Registry images), next to its local images.

## Screens
| File | Screen | States shown |
|---|---|---|
| `01-settings-none.html` | Settings → Registry, kind `none` | default / empty state with the two ways to add one |
| `02-settings-gitea.html` | Settings → Registry, kind `gitea` | provider (bundled), derived host, namespace, packages token, image-name preview, Test ok with per-step timings |
| `03-settings-external.html` | Settings → Registry, kind `external` | URL, namespace, user, inline secret input; unsaved changes; **all Test result states**: running, ok (timings), login failed, push denied, unreachable |
| `04-project-override.html` | Project → Settings → Registry | project override (`overridden here` + Reset), inherited platform value struck through, **credentials missing** (error note, red field, Test disabled with the reason) |
| `05-usage-cleanup.html` | Settings → Registry → Usage | KPIs, cleanup schedule and keep count, last result per project (ok / nothing / failed), long project name, "platform images" row, Prune more… |
| `06-prune-confirm.html` | Prune dialog over Usage | `PrunePreview`: scope segmented (older versions / untagged / a project), checklist with sizes, an in-use image that cannot be selected, irreversible warning, frees ≈ X, runs as a job |
| `07-project-images.html` | Project → Containers → Registry images | grouped by kind (run image, environment deploys), tag, architectures, size, current/previous, who uses it; the platform image card |
| `08-states.html` | Settings → Registry | loading skeleton, usage API error with Retry, gitea kind without a Gitea provider, long namespace/image names, non-Latin project (slug in the image name) |

## Decisions in this proposal
- **Usage lives under Settings → Registry, not a new Resources page.** There is no global Resources page today
  (node resources are a node tab, local images are in each project's Containers tab). The registry is one platform
  setting with one cleanup policy, so its usage, schedule and prune belong to it; a top-level page for one table
  would add a nav item for little. If a global Resources page comes later (nodes + disks + registry), the Usage view
  moves there unchanged.
- **Project images are a fourth view in Containers** (`Containers · Local images · Registry images · Volumes`),
  because the owner already looks there for a project's images and prune; a separate tab would split them.
- **The VibeMachine image per architecture is a platform row** ("platform images" in Usage; a read-only card in each
  project's Registry images) — it belongs to no project and is never pruned by a project's cleanup.
- **Prune is a dialog + job**, as the existing `PrunePreview` (DESIGN §4): items in use by a run or a deployed
  environment are listed but cannot be selected. A run or controller asking for a prune goes through the existing
  `409 confirmation_required` inbox flow; the owner's own click needs no second inbox step.

## Components
Reused: `SettingsSubNav`, `SettingField` rows (`ConfigTable`), `ProvenanceBadge`, `Segmented`, `SecretPicker`,
`StatusPill`, `KPI`, `MiniMeter`, `ContainerTable`-style grouped rows, `PrunePreview` dialog, `Dialog`, notes in the
info/warn/error tints, `SubTabs` (Containers views).
New (small): **`RegistryTestResult`** — a step list (✓ / ✕ / ● running / ○ skipped, mono, timing right-aligned) under
a state pill, plus a one-line hint for each failure kind; the same rows as `JoinProgress`, so it can share its code.

## Open questions for the owner
1. Cleanup default: keep **2** versions per image (current + previous, as VM-209 says) — or 3 for quicker rollbacks?
2. Should `gitea` be pre-selected on a fresh install that has the bundled Gitea, instead of `none`?
3. Is the Usage view enough as a sub-page of Settings → Registry, or do you want a top-level **Resources** page
   (registry + node disks) now?
4. External registries: also offer per-node pull-through mirrors (Docker Hub rate limits), or keep that out of scope?
