# Settings v2: one default + per-mode exceptions

Task VM-1664 (milestone M29), from proposal VM-1597 §3.10 (owner decision 2026-12-12, option a). This document is
the design; the schema foundation ships with VM-1664, the rest is split into the M29 tasks listed at the end.

## Problem

About 85 global keys are copies per mode: `run_as` ×5, `runtime` ×5, `network.<mode>` ×5 (the same nine allowed
hosts each time), `placement.<mode>.require|prefer` ×10, `limits.accounts.<mode>` ×8, `limits.fallback` ×5,
`guards.run.<mode>.*` 30 numbers, `inbox.auto_resolve_minutes` ×13. With the leftovers VM-1583 found
(`notifications.<channel>.*`, `registry.*`) the global config has 439 keys; an owner typically sets about a dozen.
Changing "runs may reach only these hosts" means editing five lists that must stay equal.

## The form

A per-mode group takes a `default` beside its modes. A layer's `default` stands for every mode of the group that the
same layer does not name; the modes it names are the exceptions:

```yaml
run_as: { default: root, research: user }        # every mode root, research user
network:
  default: { policy: allowlist, allow: [registry.npmjs.org, github.com] }
  research: { policy: full }                      # merged over the default: research keeps the allow list
```

- **Per layer.** Each layer (global, project, mode, task overrides) is expanded on its own before the merge, so
  inheritance keeps its meaning: a project's `default` overrides every mode the global layer set, except the modes the
  project names itself.
- **Leaf and object groups.** In a leaf group (`run_as`, `runtime`, `limits.fallback`, `limits.accounts`) a named mode
  replaces the default; in an object group (`network`, `placement`, `guards.run`) a named mode is merged over the
  default key by key (label maps and lists are still replaced whole).
- **The effective config stays flat.** `GET …/config?effective=1`, `resolveConfig()` and every reader in the master,
  node and CLI see `run_as.dev`, `run_as.test`, … as before. Only the stored layers carry `default`. API clients that
  read the flat keys of the effective config need no change; a client that reads a stored layer sees what was written.
- **Validation** runs on the expanded layer, so a bad default is named through the modes it fills
  (`run_as.dev: invalid option`).
- **Groups** (`MODE_DEFAULT_GROUPS` in `packages/shared/src/config/mode-defaults.ts`): `run_as`, `runtime`, `network`,
  `placement`, `guards.run`, `limits.fallback` over the scheduled modes; `limits.accounts` over every session mode plus
  `global_controller`; `inbox.auto_resolve_minutes` over the item kinds `question`, `decision`, `proposal`, `blocked`
  (an object group per urgency; `assumption` is a single value of its own and stays outside, VM-1685).

## Differences only

`compactModeCopies(layer)` turns a group whose layer names every mode with the same value into `{default: value}`;
partial or differing groups stay as they are. Expanding the result gives the same modes back, so it can rewrite stored
layers without changing any effective value. The built-in defaults compact to one value per group except `guards.run`
(merge and side runs have lower limits).

Since VM-1683 the config sweep at master start runs it on every stored layer (global, project) after the retired-key
migration: a compacted group is one more change in the layer's owner notice ("`run_as` set root for every mode →
`run_as.default`") and the layer is saved as a new version (History can revert it). Patches are not compacted: in a
merge patch, five equal modes and a `default` mean different things (the default leaves the modes the layer already
names as exceptions).

## Guards: a level plus exceptions

`guards.run.<mode>.*` are 30 numbers nobody tunes one by one. M29 replaces them with `guards.level: normal | strict`
(normal = today's numbers; strict = roughly half for api calls and creations, the self-raise off) plus the same
`default` + exceptions for the owner who does tune them. The table of levels lives in the schema defaults; a stored
`guards.run` keeps working as exceptions over the level.

Implemented in VM-1684: `guards.level` (Settings › General, Safety, Basic); `STRICT_RUN_GUARDS` = half of each mode's
built-in limit (at least 1) and `self_raise_max: null`. `resolveConfig` applies it after the merge to every
`guards.run.<mode>.<key>` that only the built-in layer set, so a value any layer sets (directly or through
`guards.run.default`) wins, and a project may set `level: normal` under a strict global layer.

VM-1729 adds `loose` (`LOOSE_RUN_GUARDS` = twice each mode's built-in limit, the own raise at least the doubled task
limit) for trusted projects. The settings pages show only the level and the run/controller guard numbers some layer
sets (the exceptions, each with its reset); numbers that follow the level are left out, and new exceptions are set
with `vibem config set guards.run.<mode>.<key> <n>`.

## UI

Each group shows one row for the default and one row per mode that differs, with "+ exception for <mode>" to add one
and a remove control that returns the mode to the default. Implemented in VM-1682 (`foldModeRows` in
`packages/web/src/ui/config.ts`, used by every `ConfigTable`):

- The rows are the flat effective config, so a stored layer in either form displays the same. A key folds only when
  every mode of its group has a row in the table; the default row shows the value most modes have.
- Editing the default stages `<group>.default` and resets the modes this layer sets to the old default, so they follow
  it (the layer keeps only differences). The listed exceptions are staged with their values (VM-2530): the layer's
  default would otherwise stand for one that comes from a lower layer or the built-in defaults. So the page shows
  before Save what is saved; each kept exception says so and counts as a change in the Save bar. Undo on the default
  drops these edits too. An exception of a lower layer or the built-in defaults is kept even while the old default has
  the same value and hides it (VM-2979): auto-resolve switched off for every kind and on again leaves proposals and
  blocked items at their built-in "never". A mode whose own value was changed follows the default.
- "+ exception for…" stages a mode with the default's value; "Use the default" on an exception resets it in this layer
  where that gives the default's value, else sets it to that value. Beside a staged default the mode follows it.
- A `?setting=<group>.<mode>` deep link keeps that mode's row shown.
- Labels: `settingMeta('<group>.default…')` words the mode entry for every mode ("Container user (default)", "API calls
  per run") instead of separate registry entries.

## API, one release of both forms

- Effective config: flat, unchanged.
- Stored layers (`GET /config`, `GET /projects/:id/config` without `effective`): as written. For one release they also
  answer `?form=flat` (every `default` expanded) for clients that read stored layers per mode (VM-1683).
- PATCH accepts both forms; a JSON Merge Patch `{run_as: {default: root}}` keeps the modes the layer already names as
  exceptions; `{run_as: {dev: null}}` returns dev to the default.

## Split (M29)

1. Settings UI: default row + "+ exception for <mode>" for every group; `<group>.default` registry entries.
2. Stored-layer compaction in the config sweep (notices) and `?form=flat` on the stored-layer reads, for one release.
3. Guard levels (`guards.level`, the table, the UI control) over the guard exceptions.
4. `inbox.auto_resolve_minutes` as a default + exceptions per item kind.
5. Remove the VM-1583 leftovers (`notifications.<channel>.*` duplicates, `registry.*`) through the migration framework.
