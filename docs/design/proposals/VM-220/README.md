# VM-220 — Node detail page: header + tabs (design proposal)

The owner asked on 2026-11-30 for a more readable node detail page (`/nodes/:id`) with the settings in a tab of their
own. Today the page is a single column about 5,300 px long at 1280 px wide. It has Resources, Active runs, Devices,
then ~40 settings rows inline, then System and Docker, with Live, Self-test, Disk, Node image and Deploy targets in a
side column. This proposal splits it into a fixed **header** and **tabs**, and gives the settings their own
**Settings** tab grouped by meaning. No product code changes in this task; the build follows once the owner approves.

## Intent
- **The header answers "what is this machine and can it take runs?"** It shows a status dot, the name and a status
  pill (`ready`, `cordoned`, `unreachable`, `provisioning`). One line of facts: arch · cores, RAM, GPU (or "no GPU"),
  runtimes, the run user, the agent version and protocol, and the heartbeat age. The actions are Diagnose, Cordon /
  Uncordon and Drain…; rename and remove sit in the ⋮ menu, away from the frequent actions. The header stays the same
  on every tab.
- **Overview is the glance.** Four tiles, number first: Health, Load, Runs (used / max), Updates. Below them: the Live
  meters with right-aligned values, the active runs, and the pending updates with from → to versions. The update list
  says how to apply them: the global controller proposes the commands and you approve them (VM-196). The side column
  holds the self-test and a placement summary that links to Settings. A tab with something to look at gets a dot
  (Overview: updates pending).
- **Fewer nested cards, numbers aligned.** One card per subject. Tables have right-aligned mono numbers in fixed
  columns, and meters have a fixed-width value column, so values line up down the page. Long Latin and Cyrillic project
  names truncate with the full text in `title`. Long mount paths wrap in the mono column on the phone.
- **Settings read like a form, not a dump.** Section index on the left, a search box over all ~40 keys, and sections by
  meaning: Capacity & reserve · Per-run limits · Concurrency · Placement · Runtime & isolation · Disk & cleanup · Health
  & thermal · Maintenance, plus Mounts & env (VM-135) below a divider. Each row has three columns:
  - **Setting:** the label, the key in mono and a one-line description.
  - **Value:** the control (number field, switch, or a summary that opens the existing knob dialog).
  - **Effective · source:** the effective value and where it comes from: `default` (built in), `detected` (measured on
    the machine) or `node` (set here).

  A changed row gets the orange border and tint. Its effective value shows old → new. A save bar names the changes and
  says they apply to new runs. Each section has "Reset section".
- **States are banners, not separate pages:**
  - **Offline:** red banner with since-when, lost runs and "values are the last known"; meters greyed out.
  - **Cordoned:** yellow banner saying who cordoned it and what happens to the active runs, with Drain… and Uncordon.
  - **Provisioning:** blue banner with the current step and a link to the session; the plan steps and the probe's
    inventory stand in for the not-yet-known resources.
  - **No GPU:** "no GPU" in the header facts; the GPU card explains why (the Pi's VideoCore is not one) and what that
    means for `gpu=yes` runs.

## Tabs and where today's cards go
| Tab | Content (today's card →) |
|---|---|
| **Overview** | new health tiles; Live; Active runs; Pending updates (from System › OS updates, VM-37); Self-test; Placement summary (labels, taints, windows, preferred projects) |
| **Resources** | Resources (as one aligned Capacity table with stack bars and legend); runs on the node with requests / limits / used; Disk (budgets + Free disk…); GPUs table with the VRAM note |
| **Runs** | Active runs + recent runs on this node (24 h) with outcome pills, links to Runs |
| **Devices & GPUs** | Devices (unchanged rows: exposed / allowed projects / locked / unplugged, Settings… dialog); the no-GPU explanation |
| **Terminals** | unchanged (DESIGN §5 lists it; not drawn here) |
| **Settings** | NodeSettingsCard regrouped as above; Mounts & env (VM-135) as the last section |
| **System** | System card split into Hardware, Operating system, Disks, Docker (with the inventory line linking to Containers), VibeMachine; Node image; Deploy targets |

The Docker inventory card moves to System (its one line), with a link to the existing containers view.

## Artboards
Each file is standalone HTML that uses `artboards.css`. The stylesheet carries the product tokens and kit sizes, copied
from VM-248 and extended at the end for this page. Each file is responsive: the same file is the 1280 px and the 390 px
artboard. `python3 build.py` regenerates them all.

| File | Screen · state |
|---|---|
| `01-overview.html` | gpu-box (amd64, RTX 4070), ready: header, tabs, tiles, Live, runs (long Cyrillic name), pending updates, self-test, placement |
| `02-resources.html` | Capacity table (Total / Reserve / Allocatable / Requested / Used / Per-run max, stack bars), runs with requests/limits, Disk budgets, GPUs |
| `03-runs.html` | Active + recent runs with succeeded / failed / stopped / limited |
| `04-devices.html` | GPU, block device (read-only, one project), exclusive serial device locked by a run, unplugged device |
| `05-settings.html` | Settings tab, all sections, 2 unsaved changes (save bar, changed rows) |
| `06-system.html` | Hardware, OS, disks (a very long mount path), Docker, VibeMachine, Node image, Deploy targets |
| `07-state-offline.html` | unreachable 38 min: red banner, greyed last-known meters, lost runs |
| `08-state-cordoned.html` | cordoned by the owner with 1 run left: banner with Drain… / Uncordon |
| `09-state-provisioning.html` | lab-pc being provisioned (step 4 of 5): banner, plan steps, probe inventory |
| `10-state-no-gpu.html` | pi5-master (arm64, no GPU): "no GPU" fact, full run slots, warm RAM/temperature meters, GPU explanation |

Phone (390 px): no sidebar; bottom tab bar; the header actions become a full-width button row; the tabs scroll
horizontally; tiles 2 × 2; tables become stacked rows; the settings index becomes a chip row; each setting row stacks
(label + description, then the value on the left and the effective value + source on the right); 44 px controls; no
horizontal page scroll (checked on every artboard).

## Components
**Reused:** `Card`/`CardHeader`, `Pill`, `Tag`, `ProvenanceBadge` (here `default` / `detected` / `node` / `changed`),
`Button`, the settings sub-nav and its phone chip row, the save bar, the device rows and dialogs, `MiniMeter`-style bars,
`ContainerTable`-style tables.
**New:** `NodeHeader` (facts line + actions + status), `NodeTabs` (with a count or attention dot), `StatTile` (number
first), `MeterRow` (label, bar, fixed-width right-aligned value), `StateBanner` (red / yellow / blue with actions),
`SettingRow` (label + key + description | value | effective + source; changed state).

## Open questions for the owner
1. Terminals stays a tab (DESIGN §5) though it is rarely used: keep it, or move it into the ⋮ menu?
2. Settings changes apply to new runs. Should a change of Reserve or Per-run max also re-cap running runs (live limits),
   as the thermal policy does?
3. Overview's Updates tile: should a security update turn the tile red instead of yellow?

## Notes
- Values, names and addresses are examples (`10.0.1.x`). The artboards use the dark theme tokens, as VM-248 did.
- Cordon / Uncordon / Drain buttons need VM-5 (the routes are planned there).
