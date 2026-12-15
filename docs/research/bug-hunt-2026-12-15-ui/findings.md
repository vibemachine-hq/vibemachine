# Web UI bug hunt, 15 December 2026 · VM-1994

<!-- BEGIN summary -->
**53 bug tasks filed** in M33 (labels `ui`, `bug-hunt`) for 54 confirmed findings: 1 P1, 10 P2, 42 P3. 33 unconfirmed suspicions are listed apart and not filed.
<!-- END summary -->

This hunt ran in two parts. Part 1 (run `01M9WB1X`, `e3ba16e0`) built the tooling and found the live-update bugs and
the first flows and bulk findings, then lost its screenshots with `/tmp`. Part 2 (run `01M9WDXV`, `c52a8d54` on
develop) re-shot and re-verified everything and re-ran the lost areas (error states, keyboard and screen reader, full
sweep). It also added two more passes: dialog and menu states, and project management flows. This report contains
no product changes.

## Method

- **Build and masters.** `pnpm build`, then throwaway masters from this tree on test ports 3101–3109
  (`start-master.sh`): the e2e seed (`scripts/seed-ui.mjs`), a fresh install for the setup wizard, and the bulk seed
  (`seed-bulk.mjs`). The scheduler is off.
- **Live runs.** A replay node (`live-node.sh`) ran real runs, each about 50 s, without Docker or a provider: 20+ dev,
  test, merge and controller runs started while pages were open.
- **Browser.** Chromium (Playwright, the run's cached headless shell) at 1280 × 860 with a mouse and 390 × 844 with
  touch, in light and dark. Each area kept its screenshots and looked at them as contact sheets and crops.
- **Areas.**
  - Live updates: the lead.
  - User flows, error and network states (`page.route`, offline, a 401 mid-session, slow answers), keyboard and
    screen reader, bulk data, the full screen sweep, dialog and menu states, project management flows: one helper
    pass each, on its own master.
- **Each finding** was reproduced at least twice and its cause read in the code (file and line in the task). It was
  checked with `vibem task similar --all` against open and done tasks. The earlier rounds were excluded: VM-1222/
  VM-1722 (VM-1815..1833) and VM-1959 (VM-1977..1982, VM-1986..1992).
- **Filing.** `file.py` filed every confirmed finding as its own bug in M33 (labels `ui`, `bug-hunt`, priority =
  severity). Each bug has the steps, expected and actual result, cause, duplicate check and paths. Its screenshots
  were uploaded as artifacts of VM-1994 (ids below and in `artifacts.json`) and attached to the bug.

## Setup (reusable)

- `start-master.sh <port> <dir> seed|bulk|noseed` starts a throwaway master on a test port.
  - The scheduler is off and the test-only integration adapter is on. The seeded node is kept for a day.
  - The owner password is `hunt-owner-password`.
  - `bulk` adds `seed-bulk.mjs`: a project `bulk` with a mixed-script name, 160 tasks (Cyrillic, CJK, Arabic, emoji,
    300-character and unbroken titles), 180 ended runs, 120 inbox items and 120 memory entries.
- `live-node.sh <port> <node-home>` joins a replay node (`VIBEM_TESTING=1` + `VIBEM_TEST_FAKE_RUNTIME`, a recorded
  Claude transcript).
  - Start a run with `POST /projects/shop/runs {"mode":"dev","node":"hunt-live"}`. The seed's "Test after a dev
    session" automation then starts a test run.
  - After three runs without progress, Shop enters a stall cooldown. Owner starts still work.
- `observe.mjs <port> <desktop|phone> <light|dark> <tag>` opens pages while a run starts and ends. It samples the
  project header and compares each page's live text with its text after a reload.
- `lib.mjs` holds the Playwright helpers: login, views, themes, console and network watch, a quiet-page wait and
  layout heuristics.
- `file.py` files the findings from `findings/*.json` and `report.py --write` regenerates the tables below.
  - `file.py` records finding → task in `filed.json` and screenshot → artifact in `artifacts.json`.
  - A `similar_tasks` refusal needs a decision, then `"not_duplicate": true` with the reason in `dup`.
- Each run has a `tasks_created` guard; this one had 65. Refused calls count too, so pre-check with
  `vibem task similar`.

## Findings

Severity: P1 = a broken main flow or data loss, P2 = wrong data shown as truth or a function broken with a
workaround, P3 = minor or cosmetic. "Width" and "Theme" give where each finding was seen; most layout-independent
findings hold for both.

<!-- BEGIN report.py -->
| Id | Task | P | Screen | Width | Theme | Finding | Screenshot artifacts |
|---|---|---|---|---|---|---|---|
| L1 | VM-2049 | P3 | Project Board (/projects/shop/board), task page (/projects/shop/tasks… | 1280, 390 | light, dark | A run's end does not refresh cost and usage numbers: the board card and task page Cost, the Runs model scorecard and the dashboard first-run checklist keep their old values until a reload | `01M9WF9PF69AWNFMYJTYMD93YH`, `01M9WF9PK5EKZ82DQGE25Q1E7M`, `01M9WF9PQJKXYCH8R4JTSFGNEH` |
| L2 | VM-2050 | P3 | Project header on Board, Runs, task and run pages; phone status strip | 1280, 390 | light, dark | Project header lags run starts and ends by 15-30 s and contradicts itself meanwhile ('Running: 2 dev runs' beside 'Test phase: 1 test run active') | `01M9WF9QDDGYTS9HQDNQ3N4MRW`, `01M9WF9QHM85EW7JJPDX8KCC2F` |
| L3 | VM-2048 | P3 | Sidebar › Pinned/Recent projects (every page) | 1280 | light, dark | Sidebar project rows cut a live controller session's mode to 'contr…': the mode column is a fixed 44 px | `01M9WF9ECXENYFXV0Y196Q2742`, `01M9WF9EGZ190CYRNY7ZD2YK2H` |
| L4 | VM-2051 | P2 | Inbox (/inbox?project=shop), Needs me, Dashboard Needs-you card | 1280, 390 | light, dark | Stall pause: each further no-progress streak raises another '<project>: 3 runs without progress' card while older ones stay open, and 'Resume now' on an older card leaves the pause | `01M9WF9R978S2DP2QWZ88WJJBY` |
| FL1 | VM-2069 | P2 | Dashboard (/) | 1280, 390 | light, dark | Dashboard 'Tasks done today' never counts a task moved to done: it counts task.done activity events, but the master writes task.updated | `01M9WFVJVQMNA4F8FWRAE9V9TS`, `01M9WFVJZJGN9MM8XAY6481ABM`, `01M9WFVK3DS1F2H5Z2BXJ01KT7` |
| FL2 | VM-2070 | P3 | Projects › New project (/projects?new=1) | 1280, 390 | light, dark | New project with a name already in use: the hint promises folder and repos 'shop', then a second project also named 'Shop' is created silently as shop-2 | `01M9WFVKVSSF8VEA3W1B5V5DKR`, `01M9WFVKZKQ98K3DGXRKQGR7K8`, `01M9WFVM3ATPPJ7PHTW4N9JMJW` |
| FL3 | VM-2071 | P3 | Dashboard (/) › Get to the first run | 1280, 390 | light, dark | Dashboard 'Get to the first run' checklist goes backwards when another project is created: First task and the run step turn undone for the new empty project | `01M9WFVMSCN7JH65GW5HMBPE11` |
| FL4 | VM-2072 | P3 | Inbox (/inbox?status=answered, /inbox?status=archive) | 1280, 390 | light, dark | Inbox › Answered and Archive: a project group header says '1 need you' although its only item is answered or resolved | `01M9WFVNDPS3ZR7E73KAX7J333`, `01M9WFVNHWGB82DGXRGQZSS38S`, `01M9WFVNPC77CY6J5NYZ3BP1CE` |
| FL5 | VM-2073 | P2 | Settings (/settings, every section) and project Settings (/projects/<… | 1280, 390 | light, dark | Settings drop unsaved changes without a warning: leaving through a link (sidebar or an in-page link such as 'Model rules') or reloading discards the 'N unsaved changes' | `01M9WFVPX1K9QVEA9FPREMHJVZ`, `01M9WFVQ1N415A484XTG91VTFX`, `01M9WFVQ5N8E90RVHTKTQQA9C2` |
| FL6 | VM-2074 | P3 | History (/history) › Undo by actor / time range | 1280, 390 | light, dark | History › Undo by actor / time range: the preview names milestones, memory and deleted tasks by raw ULID ('delete milestone 01M9…') and logs a 404 for a deleted task | `01M9WFVQVS1ANZYS5JJFB500GA`, `01M9WFVQZX46R2J523NDR9V370` |
| FL7 | VM-2080 (with B2) | P3 | Dashboard (/), sidebar/phone tab badge, Needs me (/needs-me), Inbox (… | 1280, 390 | light, dark | 'Needs me' means three things: Dashboard 'Needs you 7', sidebar badge and Needs me page 4, Inbox 'Needs me 1 · 1 need you' on the same data | `01M9WFVXMFZ590JA208YMBS08W`, fl7-b-dash.png (not uploaded), fl7-b-inbox-needs.png (not uploaded) |
| FL8 | VM-2075 | P3 | Settings › General (/settings) › Recent changes, after a change on Se… | 1280, 390 | light, dark | Recent changes › Revert of a permission says 'it inherits the default again (now deny)' without naming the default (allow); null values read 'not set', unset ones 'not set in this layer' | `01M9WFVRNYNNAPZ8Z0PD3MRN23`, `01M9WFVRT4JKP8DMXV6DQDMTES`, `01M9WFVRYCS2ZMXY66ERWZ8WWT` |
| FL9 | VM-2076 | P3 | Board drawer (/projects/<slug>/board?task=<KEY>) | 1280, 390 | light, dark | A task drawer left open keeps showing a task deleted elsewhere as live (status, Start / Mark done / Run now enabled) and refetches 404s on every live update | `01M9WFVSSVKAXVX9NPJ88J5JAF`, `01M9WFVSXJ6HHDM8AWVDC29DK2` |
| FL10 | VM-2077 | P3 | Board › Lanes (/projects/sync-music/board?view=lanes) | 1280 | light, dark | Board › Lanes: 'workflow.max_dev_runs is set by you in Settings → Models' links to ?section=models, which opens the top of General; there is no Models section | `01M9WFVTJKP4NZGQ16DX9WK6G8`, `01M9WFVTQXYGRKRF6ZTPH38T7X` |
| FL11 | VM-2078 | P3 | Project Automation › Schedules (/projects/shop/automations) and the N… | 1280, 390 | light, dark | Automation › Schedules: a cron with a weekday name ('0 6 * * mon', the dialog's own example) is shown raw, while '0 6 * * 1' reads 'every Monday at 06:00' | `01M9WFVVX4J32CPWK8M8XG0J1H`, `01M9WFVW0YAY2H76PNH49FJPQ2` |
| FL12 | VM-2079 | P3 | Board › Lanes › Lane C settings (/projects/sync-music/board?view=lane… | 1280 | light | Lane settings: an idle lane cannot be renamed or get another preferred model/node: Save fails with 'The lane has no open tasks' | `01M9WFVWPHE7HGYKNHVARK0WZ2`, `01M9WFVWT7XGG8JGT3QY9NZ6VK` |
| E1 | VM-2086 | P2 | Dashboard (/), header health pill, sidebar Inbox badge | 1280, 390 | light, dark | Dashboard shows missing data as facts: "Needs you 0", no health pill or status strip, and the first-run checklist asking to add an AI account while its reads load slowly or after they fail | `01M9WG0RKP1YE6V8RBZPQ5D0FN`, `01M9WG0RQJQ3K8Y71MAPXDY5VE`, `01M9WG0RVJ53F0KPGNKM3DV7FE` |
| E2 | VM-2087 | P3 | /projects, /inbox, /needs-me, /pipelines, /settings?section=automatio… | 1280, 390 | light, dark | Lists state zero counts while loading or after a failed read: Projects "0 projects · 0 active", Inbox "0 need you" and 0 on every chip, Pipelines 0; Needs me stuck on "Loading…" | `01M9WG0SH0NC2DQP026A990R9D`, `01M9WG0SMTG9RFFVDE9CR08G0K`, `01M9WG0SRDHJ4Z3ZS3H1R6XW5Y` |
| E3 | VM-2093 | P3 | /projects/<slug>/* (Board, Runs, run page, Memory, Settings, Controll… | 1280, 390 | light | Every project page titles a failed project read (500 or 403) "Project not found" for a project that exists, with no Retry | `01M9WG0TGTPY6BF0FKY417PAV2`, `01M9WG0TMJ9HRGV82RR6HX3TRZ` |
| E4 | VM-2088 | P3 | /projects/<slug>/settings (General, MCP, Skills, Rules, Secrets, Perm… | 1280 | light | Settings show platform defaults as the current values when the config read fails: project General "nothing overridden", Prompt builder "Minimal · DEFAULT" (real: Targeted · GLOBAL), no error | `01M9WG0V4T1KRMX3KBVWAWEW99`, `01M9WG0V8TAAWEMWPKF6VE3R3W`, `01M9WG0VCG1KDPPQ108EYYF4EE` |
| E5 | VM-2089 | P2 | Any page (seen on Board, Inbox, project Controller) after Settings › … | 1280, 390 | light, dark | A session signed out while the app is open is never noticed: "Reconnecting to the master… nothing is lost" and "Authentication required." instead of the sign-in card | `01M9WG0W1YM87DNBMNDZW3AXHP`, `01M9WG0WFT3SR6GSD12CZH0F4N`, `01M9WG0WKTWSG53S0NECH8QQ01` |
| E6 | VM-2090 | P2 | /projects/shop/board (New task dialog); any mutation (task, note, inb… | 1280, 390 | light, dark | Offline, an action hangs on "Saving…" with no offline notice and is sent when the connection returns, even after Cancel: a cancelled New task is created later | `01M9WG0XCFHDS602671S3BCVQX`, `01M9WG0XGSNEQ8EYX6QMW46SKZ`, `01M9WG0XMGHSDSJYHEZXCGK0NX` |
| E7 | VM-2094 | P3 | Every page (seen on /projects/shop/board): header pill and reconnect … | 1280 | light | When only the events WebSocket is refused (proxy without upgrades), the UI says "offline · Reconnecting to the master…" forever and no list refreshes, while the API works | `01M9WG0YA7BM679BZHJTJVJKHQ` |
| E8 | VM-2091 | P3 | /projects/sync-music/runs/01M9WE47HSQWE3HYM1N07SMJ5B › Transcript (a … | 1280, 390 | light, dark | Run page: a failed transcript read also says "The agent has not said anything yet" with 0 messages, 0 tools, 0 in/out beside tokens 42k/8.4k | `01M9WG0YT9KHFBXF3YJS7444K5`, `01M9WG0YYAK22H3PMH8KZQ65TC` |
| E9 | VM-2092 | P3 | /projects/<slug>/tasks/<KEY>, /projects/<slug>/runs/<id> with a key o… | 1280 | light | A task or run of another project opens inside the wrong project's frame: /projects/shop/tasks/SM-1 shows Sync Music's task under Shop's header and buttons | `01M9WG1041P12QBQARGCV052PS`, `01M9WG108KCTHBM5Z6Q4GDRS26` |
| E10 | VM-2095 | P2 | Every page (shown on /projects/shop/board at 1280 light and /inbox at… | 1280, 390 | light, dark | No error boundary in the web UI: one render error in one card blanks the whole app (no sidebar, no message, no reload button) | `01M9WG11BMKEYQ0VA1QQRB7G5D`, `01M9WG11F81Z5PBMZ07G1TDVX3` |
| A1 | VM-2052 | P2 | Every dialog built on Dialog (pages/controls.tsx, 61 files: Add node,… | 1280, 390 | light, dark | Modals leak keyboard focus: Dialog never focuses itself, Tab walks out of dialogs, phone sheets and the drawer, closing drops focus | `01M9WFDJPJQQTXA72QM4JCSS0C`, `01M9WFDJTJJ1ND4AQTZCMR5QFG`, `01M9WFDJYASR6Y5DF7TP49S051` |
| A2 | VM-2053 | P3 | /projects (New ▾, '<project> actions'), project header 'Pause ▾', con… | 1280, 390 | light, dark | Menus, radio groups and tab lists ignore the arrow keys: menus keep focus on their button, each radio and tab is its own Tab stop | `01M9WFDKKKE2FQB23C8VY4HT5K`, `01M9WFDKQDCEBXQRGS07CG2TB8`, `01M9WFDKV48WFNQJVW06SBZEKW` |
| A3 | VM-2054 | P3 | Every page at 1280 (shell); /projects/shop/board measured | 1280 | light, dark | No skip link: keyboard users press Tab 25 times through the sidebar and top bar before reaching a page's content (Board) | `01M9WFDN18BYX2C5KX1THVK7Z4` |
| A4 | VM-2055 | P3 | /settings (save bar), project header Rename project (/projects/shop/b… | 1280, 390 | light, dark | Save errors are silent for screen readers: Settings save bar, project rename and New project show plain text (no role=alert) | `01M9WFDNN8VXH2F8VTTC5QMPN4`, `01M9WFDNS4BJHKQGJSV3FR6GVP`, `01M9WFDNWZ6FNGM89KDBVMPSQ5` |
| A5 | VM-2056 | P3 | /projects/shop/board, /runs, /controller, /memory, /settings (project… | 1280, 390 | light, dark | Two identical h1 on project pages and Settings ('Shop'/'Shop'), no heading for the section; a run page's title names no run | `01M9WFDN18BYX2C5KX1THVK7Z4` |
| A6 | VM-2057 | P3 | /projects/shop/board (kanban) | 1280, 390 | light, dark | Board: moving a card with Alt+Arrow gives screen-reader users no feedback (no live announcement of the new column) | `01M9WFDQ35HTSQNDE8KD365DMG` |
| A7 | VM-2058 | P3 | Inbox, Needs me, Board header, Projects, Memory, Settings, Usage, Sea… | 1280, 390 | light | Light theme: tinted status chips and badges have 3.9–4.5:1 text contrast at 10–12 px (approval, active, test, careful, counts, 'Turn on') | `01M9WFDQQ61ZRF7D7APNZR1RFZ` |
| A8 | VM-2059 | P3 | /usage (Accounts section, an account whose windows are unknown, e.g. … | 1280, 390 | light, dark | Usage › Accounts: a chart's screen-reader label reads 'latest 5 h unknown%, weekly unknown%' for an account without window data | `01M9WFDRWF5JQZN3FDTRX8ZBCV`, `01M9WFDS04TAXE3F09X0JXFDZS` |
| A9 | VM-2060 | P3 | /settings, /inbox, /projects/shop/tasks/SHO-1 at 390 (any long page u… | 390 | light, dark | Phone: tabbing down a page scrolls the focused control under the fixed bottom tab bar, where it is hidden (Settings, Inbox, task page) | `01M9WFDT2ZAPFHC52W99GW7XN0`, `01M9WFDT70PY95Y4X52Q0NREXN`, `01M9WFDTBSPA3JBVZHWWYGQ28Q` |
| B1 | VM-2061 | P3 | /search?q=…, command palette (Ctrl K) on any page | 1280, 390 | light, dark | Search and the command palette find no Chinese/Japanese word inside a title (购物车, 日期格式 → 'No results') and never match emoji | `01M9WFN7ZWN3MMPC5R9CR19879`, `01M9WFN85N9DV6V6PXQFGZWQDV` |
| B2 | VM-2080 (with FL7) | P3 | / (Needs you KPI), /inbox (header and Needs me tab), /needs-me (heade… | 1280, 390 | light, dark | 'Needs you' counts disagree between Dashboard, Inbox and Needs me (seed: 7 / 1 / 4; 224 open items: 224 / 218 / 195): three definitions of 'needs you' | `01M9WFVXG3QB1X24J0TZJENZ61`, `01M9WFVXMFZ590JA208YMBS08W`, `01M9WFVXREY4BE0N7TF08HG3ZB` |
| B3 | VM-2067 | P3 | /projects › New › Product (New project dialog); same input limit in R… | 1280, 390 | light, dark | Name fields take 200 characters but the master only 100: a longer project name fails with a bare 'Invalid request body.' below the form | `01M9WFN99GMT1BEV2YFV0E2PQQ`, `01M9WFN9DX88MQDWEZ892AYP5V` |
| B4 | VM-2068 | P2 | /inbox (selection mode: Select ▾ › All visible, then any action); /ne… | 1280, 390 | light, dark | Inbox bulk actions and Needs me 'Accept all recommended' fail for more than 200 items: the UI sends every id in one request, the master takes at most 200 | `01M9WFN9Y6NQVQN8B2GDQXNNT8`, `01M9WFNA2BVSAFEHTWP6ADNCMY`, `01M9WFNA7JY72302T4DE7T5KQ1` |
| B5 | VM-2062 | P3 | /activity (All), also the Inbox health item's version and every open … | 1280, 390 | light, dark | An open health item is rewritten on every 2-minute check: Activity gets an identical 'inbox.updated · Node … is offline' row every 2 min | `01M9WFNAR4CEDFNE3B5ZGG50D7` |
| B6 | VM-2063 | P3 | /usage?project=bulk&by=task (Breakdown, Tasks tab) | 390 | light, dark | Usage › Breakdown › Tasks on phones cuts every task title to about 8 characters ('Fix the ca…', 'Translate …'): the rows cannot be told apart | `01M9WFNBD0Z1Q6N7T753MJVW63`, `01M9WFNBHE0N480DMY5DF2WG1V` |
| B7 | VM-2064 | P3 | Usage › Breakdown › Tasks (390), Board list and cards, task page titl… | 1280, 390 | light, dark | Right-to-left titles are laid out as left-to-right text: a cut Arabic title shows its last word instead of its first, wrapped lines start on the left | `01M9WFNBD0Z1Q6N7T753MJVW63`, `01M9WFNCBMXPWA5F4WZQXSAPHE`, `01M9WFNCFZ1094S2W2JH381JTX` |
| B8 | VM-2065 | P3 | Project header Needs you button (/projects/bulk/*), phone top bar, si… | 1280, 390 | light, dark | Project header 'Needs you' and the sidebar project badges count only the first 200 open inbox items: Bulk shows 173 while its inbox has 185 | `01M9WFND5F8GNH5WBVVE2JFMNK`, `01M9WFNDA09MV2964AVDFN3Z35` |
| B9 | VM-2052 (same bug, noted there) | P3 | /projects › New › Product (New project dialog); the shared Dialog of … | 1280, 390 | light, dark | Dialogs say aria-modal but do not keep keyboard focus: Tab walks from the New project dialog into the page behind it | b9-focus-behind-1280-dark.png (not uploaded) |
| B10 | VM-2066 | P3 | /projects/bulk/board?view=lanes (an open lane with a task whose title… | 1280, 390 | light, dark | Board › Lanes: a lane's task card splits the task key over two lines ('BUL-' / '2 Unbroken_…') when the title is one long word | `01M9WFNEEG05C9SCCT7SCBGD54`, `01M9WFNEKFZ6PZ02S8X05S7VXB` |
| S1 | VM-2081 | P3 | /projects/<slug>/runs (phone cards), e.g. /projects/sync-music/runs | 390 | light, dark | Runs list on the phone: a run card's metrics row breaks inside its items ('1 / task', 'peak — of 3 / GB', '5.0k / out') instead of wrapping whole items | `01M9WFZQ94AHA4VHEKA0014CV1`, `01M9WFZQDEEQ4EPD3DMCNN9EDP`, `01M9WFZQHJVK8KT2JWPSKHCNPW` |
| S2 | VM-2082 | P3 | Every page (shell); sidebar and More › Light/Dark theme | 1280, 390 | light, dark | Theme 'system' is read only at page load: an OS light/dark switch leaves the open app in the old theme, the toggle has no way back to the system theme, and theme-color stays dark in light | `01M9WFZR879QNKZBC60XRHG5S6`, `01M9WFZRCCHSEWENPJWJ5MSNN9` |
| S3 | VM-2083 | P3 | /projects/<slug>/controller and /controller on phones (375x667 portra… | 375x667, 844x390 | dark, light | Phone: the controller opens without its top bar and status strip when the transcript is taller than the screen — the chat's jump to the end slides the phone chrome away | `01M9WFZS34GC5R2PRV4Z4XZ5C3`, `01M9WFZS7VZGNBD15020SJ1B7Z`, `01M9WFZSDD8K18XHM0EW0PTXWJ` |
| S4 | VM-2084 | P3 | /settings?section=limits (Account priority card) and /integrations/ai… | 1280, 390 | light, dark | Account priority has two numberings: Settings › Limits › Account priority shows the raw priority (0, 1), Integrations › AI › Account pool shows positions (1, 2) for the same order | `01M9WFZTKR4BP64RZ2PPCZZRXY`, `01M9WFZTR010ZK5TA4PZVD5EDM`, `01M9WFZTVZ639RGP3T6EC2WMA2` |
| S5 | VM-2085 | P3 | /usage?project=<slug that does not exist> (a stale link or a deleted … | 1280, 390 | light, dark | Usage with an unknown ?project=: a dozen requests still go out and 404 (console errors), the tiles stay '…' and the 7-day chart is titled 'Cost per hour' | `01M9WFZVJ7CPG85DVJZG6X1WQV`, `01M9WFZVPQJZM5F2ZDFAVHZWK6` |
| D3 | VM-2096 | P3 | /nodes/pi5-master (Rename pi5-master), /projects/shop/settings?sectio… | 1280, 390 | light, dark | Forms show only 'Invalid request body.' when the master refuses a field: its per-field reason (validation_failed details) is dropped | `01M9WGWSRDMHYGGHC8DE1TNJCE`, `01M9WGWT1WBNR7APWS41BKR4XP`, `01M9WGWTY0S6N8ZM67WKZWWPAS` |
| D1 | VM-2097 | P3 | /projects/sync-music/board?view=lanes (lane ⋮ menu); /projects/shop/b… | 390, 1280 | light, dark | Board popovers hidden: at 390 a short lane's ⋮ menu is clipped by its lane card (Close lane… cut off); Filters opens under the task drawer | `01M9WGWW5P46P4X52ZRC3M1JAE`, `01M9WGWWBA7A9M09RBHGQ79419` |
| D2 | VM-2098 | P3 | /projects/shop/memory (Export now; at 390 inside More memory actions)… | 1280, 390 | light, dark | Expected refusals answer HTTP 409 and log console errors: Memory › Export now without a workspace repo, MCP › Check now with no node | `01M9WGWX0V8DW3JA3Q8W24BWF8`, `01M9WGWX5NBJME9J08PXGN6VAY` |
| PF1 | VM-2099 | P2 | /projects/<slug>/settings?section=danger, /projects?status=archived (… | 1280, 390 | light, dark | An archived project cannot be restored from the UI: no Resume/Unarchive in the header, phone sheet, Projects row menu or Danger zone | `01M9WHJHS390PPYF6C46NA4DE2` |
| PF2 | VM-2100 | P1 | /pipelines/<name> (Delete dialog), /pipelines/<name>/runs, /pipelines… | 1280, 390 | light, dark | Deleting a pipeline wipes all its runs and step logs although the dialog promises 'Its history stays'; run pages show 'Run not found' | `01M9WHV42D0TZY8MXVX7M48X6G`, `01M9WHV4697VR2RX073G8AQHFW` |

### Unconfirmed suspicions (not filed)

- **live** · Dashboard Live runs polls GET /runs/:id/monitor for runs whose node is unreachable (409) or cannot inspect (502) and logs console errors — Seen only with the replay node (no inspect) and after killing the node; a Docker node answers the monitor. Same class as VM-1256.
- **live** · After a master restart the UI stays 'offline · Reconnecting…' up to 30 s although the master is back (back-off 1→30 s, no retry on focus or online) — Design choice of events.tsx backoffMs; the page recovered and refetched by itself.
- **live** · 6 owner-started dev runs pinned to node hunt-live all ran at once although its capacity.max_runs is 4 (the Dashboard then reads 'Runs 2/2 · 7 away') — Backend placement, not UI; a run started with an explicit node may deliberately bypass the node's run limit (not found in SPEC/API). Seen on the replay node only.
- **flows** · Cancelling a task from the card menu or the drawer has no confirmation — Checked on c52a8d54: Cancel task changes the status at once (no dialog), but there is feedback — the drawer shows 'cancelled' with Reopen and the card leaves the open columns — and it is reversible. DESIGN.md:495 asks for a confirmation only for destructive a…
- **flows** · A backlog task offers 'Reopen' (its backlog → ready move), and the phone action bar's first button is 'Mark done' — Reproduced on c52a8d54 (SM-12 created in backlog: desktop Mark done · Reopen · Block · Cancel task; phone bar Mark done · Reopen). The labels come from packages/web/src/pages/board/model.ts:47-71 and BAR_FIRST (:89); 'Reopen' for a task never closed and 'Mark…
- **flows** · After Delete task the open drawer refetches the deleted task (404s) — Part of FL9 (verified).
- **flows** · Milestone drawer: the × button's accessible name is 'Close milestone' (packages/web/src/pages/milestones/MilestonesPage.tsx:380), which reads like completing the milestone — Wording only (a11y area); not worth its own task under this run's task cap. Fold into an a11y labels task if one is filed.
- **flows** · Add account › Anthropic API key (second step of the dialog) at 390 dark shows no scrim behind it, while the first step dims the page — Seen on one screenshot (acct-a-2key.png), not checked at 1280 or light; cosmetic.
- **errors** · A screenshot whose content is gone (GET /artifacts/<id>/content 404) shows the browser broken-image icon with the alt text in the run Artifacts viewer, no file-missing note — Retention deletes the artifact row with its content, so this needs a damaged data dir or a restore without artifact files; seen only with an injected 404 (.hunt/shots/errors/art/art-run-artifacts-404-1280-dark.png).
- **errors** · The header pill keeps saying live while the browser is offline (navigator.onLine false for 10 s): the app does not use the browser offline/online events — Chromium offline emulation keeps an already open WebSocket alive; a real network loss usually closes the socket, so the pill may well turn offline in practice.
- **errors** · Task page Commits says No commits yet when the task runs read fails (the Runs section above shows the error) — Minor: the error is visible right above; commits come from the same runs query.
- **a11y** · Stale node metrics (unreachable node) are dimmed with opacity-45 + grayscale: 2.2:1 (light) / 2.7:1 (dark) text contrast on Nodes and the Dashboard Nodes card — Deliberate 'last heartbeat' styling (NodesPage.tsx:575, kit.tsx:316); whether stale values must meet 4.5:1 is a design decision.
- **a11y** · Controller chat and run transcripts have no role=log or polite live region for new messages: replies arriving during a session are not announced (only the 'working' status line is role=status, transcript/Transcript.tsx:1301) — Read in code only; no live session on this master (no node) to hear a reply arrive.
- **a11y** · A run's status change (running → succeeded/failed) on the run page and the Board is not in a live region — Code only (RunLive.tsx has role=status for monitor errors only); not observed with a live run.
- **a11y** · Route changes are not announced and focus stays on the clicked link (SPA navigation): screen-reader users get no cue that the page changed besides document.title — Common SPA behaviour, not a WCAG failure by itself; needs a real screen reader to judge.
- **a11y** · Answering an inbox card by keyboard drops focus to <body> (the option button is replaced by the sent state); Chrome's next Tab still lands on Undo — The next Tab continues in place in Chromium; impact on screen-reader virtual cursors not tested.
- **bulk** · A backlog task offers 'Reopen' (it moves the task to ready) and on the phone its first action is 'Mark done' — Checked: works as designed — DESIGN §Board: 'Dropping backlog cards above the divider reopens them (ready)'; packages/web/src/pages/board/model.ts ACTION_FROM.reopen includes backlog and BAR_FIRST puts done before reopen. A wording/design question ('Make read…
- **bulk** · Long titles clipped without a tooltip on Usage and the Board list — Checked: the Usage breakdown rows have a title tooltip at 1280 (UsagePage.tsx:945); on phones the cut is filed as B6. The Board list clamps the 300-character and unbroken titles to two lines without a tooltip, but one click opens the drawer with the full titl…
- **sweep** · Task actions offer 'Reopen' for an in-progress task (drawer, task page, phone sheet); it moves the task back to ready — By design per packages/web/src/pages/board/model.ts:55-59 (VM-885: the board offers reopen instead of release); a wording question for the owner, not a defect. Part 1 noted the same for backlog tasks.
- **sweep** · Run page › Details of an ended test run says 'No task verified yet (a test run checks the tasks in review).' — Copy nit: noTaskText (packages/web/src/pages/runs/RunPage.tsx:701-715) ignores whether the run ended; 'yet' reads wrong on a failed or succeeded run. Too small for a task of its own.
- **sweep** · Run log › Secrets step: the comma between name chips wraps to the start of the next line (', VIBEM_TOKEN') at 390 — Cosmetic nit seen once on run ba8j1hdk at 390; not filed.
- **sweep** · New task dialog › Verification placeholder 'run scripts/cluster-it.sh' names a script of VibeMachine's own repo in every project — Placeholder copy (packages/web/src/pages/board/TaskForm.tsx); harmless example, owner's call.
- **sweep** · Dashboard Runs tile '0 running · no node ready · 3 away · 1 session' beside 'Live runs 4' — Consistent once 'away' is read as 'on unreachable nodes' (Nodes says '3 on unreachable nodes'); a wording question, not wrong data.
- **sweep** · Simple mode: board cards still show 'LANE A/B/C' chips although simple mode hides the Lanes view and the lanes strip — SPEC (VM-1779) names only the Lanes view and strip; whether card lane chips count as an expert concept is the owner's call (seen on /projects/sync-music/board at 1280 in simple mode).
- **states** · Settings › Tokens › Create token: a name of spaces only disables Create without saying why (1280 light) — 
- **states** · Project › Automations › Add rule: an unknown event ('no.such.event') disables Add rule with no visible reason (1280 light) — 
- **states** · Search/command palette: 'SHO-1' also ranks 'Shop' and other '1' matches (relevance; the class of bulk B1) — 
- **pflows** · Controller/chat composer: with the node offline the composer invites typing and the hint 'messages reach the session once it is back' (ControllerChat.tsx:130-135) is shown only as a tooltip, an sr-only live region or the narrow-card note (… — The red refusal under the composer is clear and the text is kept, so nothing is lost; the hint only matters when a session is already running. Wording/visibility issue, not worth its own task.
- **pflows** · Memory: after deleting the selected entry the detail pane shows 'Entry not found' (also after a reload, the URL keeps ?entry=) instead of going back to 'Select an entry' — Cosmetic (P3); reproduced twice (mem2-* shots). Could be grouped into a Memory cosmetics task if one is filed.
- **pflows** · Project description can be set only when the project is created: Settings › General shows it read-only (ProjectSettings.tsx:325, only when set) and no UI or CLI field edits it, although PATCH /projects/:id accepts description (shared/src/s… — Low impact: the description is used only as the default of 'Save as template' (templates/Templates.tsx:405) and on repo creation. A gap rather than a bug; possibly intended.
- **pflows** · Inconsistent save models in Project Settings: MCP switches and skill mode checkboxes save at once, Tools/Permissions/Registry use the bottom unsaved bar with Save, Prompts and Rules use a per-card 'Save new version'; the skill mode checkbo… — Each model works and persists; dropped unsaved changes on navigation are VM-2073 (FL5). Design consistency only.
- **pflows** · Skills › Delete uses a native window.confirm (SkillsPanel.tsx:367) — the only delete in the app besides DangerSwitches without the in-app confirm dialog (unthemed in dark, browser chrome on phones) — Works; cosmetic/consistency (P3).
- **pflows** · Expected refusals still log console errors: Run runbook / Start chat / controller send without a node answer 409 and the browser logs 'Failed to load resource … 409' — Same class as VM-1256 / VM-616 (409/502 console noise on refusals); not re-reported.

### Coverage per area

**live**

- Replay node (live-node.sh) on a seeded master: 8 dev runs started through the API while Dashboard, project Runs, Board, Nodes, node page, Activity, Needs me, Usage, task page and the run page were open (1280 light, 390 dark, 1280 dark); each page's text after the run ended compared with its text after a reload
- Run page live: starting → running → succeeded without a reload (status pill, Live tab, composer, transcript, cost) — fine
- Node metrics on Nodes, node page and the Dashboard Nodes card update live — fine
- Board columns follow a run's start (ready → in progress) and end — fine
- Inbox item raised and answered through the API while Dashboard, Inbox, Needs me and Board were open: badges, counts and lists follow without a reload — fine
- Node of a live run killed (SIGKILL) and restarted: unreachable after ~60 s on every open page, the run page warns 'node offline' (VM-1233 fix holds), back to ready and the run to lost — fine
- Master restarted with Board and Dashboard open: pill offline/Reconnecting…, back to live after the back-off, a task created afterwards appears on the open board — fine
- Project controller chat on the replay node: message shown at once, composer cleared, session starts, transcript streams, session ends, folds into 'Show earlier session' after a reload — fine
- Two devices edit one task: the second save answers 409 and the dialog says 'The task changed while you were editing. Reload it (your changes are dropped)'; no lost update — fine
- Typed but unsent text survives live updates of the same domain (inbox answer note, task note, controller composer, board search, memory search) — fine
- Part 2 (c52a8d54): observe.mjs at 1280 light; focused re-shoots of L1 (card and task Cost live vs reload), L2 (header sampled every 2 s against GET /runs), L3 (controller session from the chat page), L4 (two open stall cards at 1280 light and 390 dark); 6 dev runs started at once with Runs, Dashboard and a run page open (1280 dark): rows, statuses and run page followed live (header lag only, L2)
- Reconnect after missed events: events.tsx:131 invalidates every query on a reconnect (attempt > 0), so events missed while offline are refetched — code read, no finding
- Part 2, 390 dark: Projects, node page, Board, Workbench, Jobs, Milestones, Controller, More and the run page compared live vs reload around a run: only the Board card cost differs (L1); the Milestones 'moved to Board › Milestones' notice is a one-time redirect note
- Part 2 flows on the replay node: Run now › Dev from the phone header (opens the new run), Stop › Finish and stop (banner with Cancel, ends 'succeeded · finished on request'), a half-typed New task dialog through a run start and end (text kept), the sidebar theme toggle on 8 pages vs a fresh load (same) — fine
- not covered: Workbench Terminal/Browser with a live node (the replay node has no Docker)
- not covered: Research and design runs live

**flows**

- Fresh install: setup wizard 5 steps, first project, first task, dashboard checklist (1280)
- New project (blank, template, validation, taken name)
- Tasks: create, edit, status changes, notes, delete/cancel, task page and drawer
- Inbox answers of several kinds from Inbox, Needs me and the dashboard
- Settings change and revert from Recent changes and History undo
- Memory, milestones, lanes, schedules, runbook in an empty section (VM-1815 did not come back)
- Part 2 (run 01M9WDXVQ7FDBTR7RCME5CX36T, c52a8d54): FL1-FL12 reproduced twice each in the browser at 1280 light and 390 dark, causes read in code, duplicates checked (FL11 partly: '@weekly' is in words now)
- Secrets add → same-name add (warns 'Replaces the stored value', button Replace) → replace → rename → delete (confirm names the secret): global at 1280 light, project Shop at 390 dark — fine
- API tokens create (Cyrillic + emoji name, scopes, expiry; shown-once banner with Copy) and revoke (confirm 'Clients using this token get 401 at once'): 1280 light and 390 dark — fine (the scope list shows 'Controller of Shop' twice after FL2)
- Milestone create (Cyrillic title, acceptance lines) → drawer → Check acceptance… Record failure / Record pass (a milestone with 0 tasks turns done on a pass, as its text says): 1280 light — fine
- Automation › Add rule (event run.ended, condition, create-task action with placeholders, non-Latin name): saved and listed at 1280; dialog at 390 dark — fine
- Search: a task created through the API is found at once by /search (title word and description word) and by the command palette (prefix) — fine
- Setup wizard at 390 dark on a fresh master: code + password → AI account (Skip) → First project (three sources, templates); after a re-login the dashboard checklist takes over (wizard not resumed, by design) — fine
- Integrations › Add integration: 'Fake (test)' git provider with a Cyrillic name and a fake token, listed with its capabilities: 1280 light — fine
- Nodes › Add node › Manual › Create join token (one-time, CA pin), listed under Join tokens, Revoke… with a confirm at 390 dark → 'Join tokens 0' — fine
- Integrations › AI › + Account dialog at 390 dark: the five sign-in kinds, Anthropic API key form filled with fake values (not submitted, to avoid a provider call)
- not covered: Lane create (+ Lane) and Close lane…; lane task order drag and drop
- not covered: Submitting the Add account forms (would call the provider with a fake key) and device/setup-token logins
- not covered: Setup wizard steps 4-5 (first task, ready check) at 390: the wizard was left after step 3 by a re-login; the dashboard checklist covered the rest
- not covered: Webhook / ask / start-run rule actions firing (the scheduler is off on the throwaway master)
- not covered: Integration edit, test connection and delete; non-git integration kinds (notify, AI, trackers)

**errors**

- Failed reads (403 and 500 after the 3 retries) on 24 main screens, first all GETs at once, then each page's main query alone (Dashboard per KPI request, Board kanban/list, task page, drawer, Inbox, Needs me, Runs, run page, Memory, Milestones, Nodes, node page, Usage, Activity, Search, Settings, project Settings, project and global Controller, History, Projects, Chats), 1280 light; key cases at 3…
- 17 global Settings sections and 12 project Settings sections with their reads failing; run page transcript, task notes, task runs and git links failing
- Failed writes with the master's real error bodies: New project (500), New task, Settings save (500 and 409 version_conflict), Run now (409), inbox answer (500, 390 dark), task Start (500): each shows a clear error, keeps the input and rolls back — fine
- Session end mid-use: browser cookie lost, session signed out on the master (logout of the same session, DELETE /auth/sessions/<id> from another device) with a half-typed task and chat message (1280 light, 390 dark) → E5
- Offline (Chromium offline mode) on Board and the New task dialog at 390 light and 1280 dark → E6; back online the app recovers
- Slow network: every GET delayed 6 s on 27 pages at 1280 light and 5 at 390 dark (loading states) → E1/E2; double submit with a 3 s POST delay (Enter ×3 or double click) on New project, New task, task note and API token: no duplicates — fine
- Events WebSocket refused while REST works (Playwright routeWebSocket) → E7; unknown task, run, drawer and node URLs show clear not-found states — fine; a task or run of another project under the wrong slug → E9
- One malformed field in an API answer (labels: null on a task, options: null on an inbox item) → E10 (whole app blank)
- not covered: Workbench Terminal/Browser error states (needs a Docker node)
- not covered: Login and setup wizard error states (round 2 covered them, VM-1981)
- not covered: Attachment uploads over the limit (413): checked in code only (per-route ATTACHMENT_BODY_LIMIT)

**a11y**

- Seeded master (start-master.sh 3103 seed), headless Chromium 1259, scripts in .hunt/scripts/a11y: scan.mjs (CDP accessibility tree: unnamed or odd control names; landmarks, h1, document.title, live regions, duplicate ids, WCAG text contrast against the effective background, first Tab stops) on Dashboard, Inbox, Needs me, Board kanban and list, task page, Runs, run page, Controller, Memory, Nodes,…
- Every control on those pages has an accessible name (CDP AX tree); the New task and Add node dialogs' fields are labelled; the Projects Sort select is named 'Sort' (the part-1 suspicion 'SortPriorityNameNewest' came from textContent, not the accessible name) — fine
- Landmarks: one main, nav 'Main' plus labelled section navs on every page; lang=en; document.title follows the route — fine (run page see A5)
- Focus rings (rings.mjs): 2 px accent outline with 2 px offset on cards, chips, buttons, inputs, selects, switches, tabs, links in light and dark; the controller composer shows focus on its wrapper — fine
- Command palette: combobox + listbox, aria-activedescendant follows ArrowDown, Tab stays in the input, Escape closes — fine
- Board card menu (⋯ Move to…): focus moves to the first item, arrows move, Escape returns focus to the button — fine
- Board card keyboard move: Alt+Arrow moves a card between columns (aria-keyshortcuts announced) — works (feedback see A6)
- Form errors of the New task dialog: aria-invalid + aria-describedby + role=alert, focus on the field — fine
- prefers-reduced-motion: no running animation on Dashboard, Board, Runs, Nodes except the scroll-driven tab-strip fade — fine
- Dark theme text contrast on the main screens: no failure except dimmed stale node metrics (suspicion)
- Keyboard-only flows that work: answer an inbox question (focus the option, Enter; Undo is the next Tab stop inside a live region), open a task from the board (Enter), move a card (Alt+Arrow), card ⋯ menu, palette, login (focus in the field, wrong password announced with aria-invalid)
- Drag-and-drop lists all have a keyboard alternative (board cards, lanes, sidebar projects, milestones, pipeline steps)
- Pointer-only elements: none reachable only by mouse on 22 routes (the Settings label's repeated last word is aria-hidden on purpose)
- Reflow at 320 px (WCAG 1.4.10) on 17 main routes: no horizontal scrolling, no <img> without alt
- Usage charts are svg role=img with a descriptive aria-label (one wrong value, A8)
- Phone sheets (Menu, Status, Sections, card actions) move focus in and return it on Escape (the Tab leak is part of A1)
- not covered: Real screen readers (NVDA, VoiceOver, TalkBack): only the Chromium accessibility tree and DOM checks
- not covered: Run status changes and chat replies arriving live (no live node on this master; the lead's live pass covers live updates)
- not covered: Text spacing override (WCAG 1.4.12) and Windows high-contrast mode
- not covered: Workbench terminal and browser panes, Lightbox, pipeline editor

**bulk**

- Project bulk (160 tasks, 180 runs, 120 memory entries, 224 open inbox items, 8 lanes) at 1280 and 390, light and dark: Board Kanban/List/Lanes/Milestones, Runs, Memory, Activity, Inbox, Needs me, task pages with the 300-character, unbroken, Arabic and CJK titles, Projects, Dashboard, Search, History; each loads in under 1.1 s, no horizontal scroll, no console errors
- Runs list with 180 runs: 50 per page, Load more reaches all 180, no duplicate rows — fine
- Memory with 120 entries: Load more reaches all, search finds Cyrillic, CJK (whole words) and Latin words — fine
- Activity: 100 rows, Load older reaches all 161 — fine
- Inbox with 185 project items: answering a card 25 cards down keeps the scroll position; the answered card leaves after the undo window — fine
- Phone Kanban with 125 open cards: the column strip stays sticky, the column links jump to their section — fine
- Inbox and Needs me cards with 140-character and unbroken option labels wrap inside their buttons at 390 — fine
- Tab titles with the emoji/CJK project name ('Bulk — масові дані 批量数据 🚚 · BUL-1 · VibeMachine'), sidebar rows and the phone top bar cut long names with an ellipsis — fine
- Part-1 suspicions: Projects › Sort select — its accessible name is 'Sort' (Chromium accessibility tree), the 'SortPriorityNameNewest' text was the label's textContent: fine, dropped. The page behind the New project dialog is not inert: confirmed, B9. Backlog task 'Reopen': as designed, kept as a suspicion. Long titles without a tooltip: see the suspicion and B6
- not covered: Inbox selection mode on the phone (it lives in the Filters sheet); B4 was reproduced at 1280 light and dark only — the code path is the same
- not covered: Needs me 'Accept all recommended' with more than 200 acceptable items on screen (code read only; this data had 72)
- not covered: Dialogs with Arabic text (no seeded dialog content is Arabic)

**sweep**

- 121 routes x 4 (1280x860 light/dark, 390x844 touch light/dark) = 484 captures on the seed (scripts/seed-ui.mjs): all 69 STATIC routes of e2e/helpers.ts plus activity jobs/history tabs, board list/milestones views and drawer, task pages SHO-1/SHO-2, project automation/pipelines/runbooks/lanes/inbox redirects, every project settings section (integrations, mcp, skills, prompts, rules, tools, registr…
- Automatic per capture: horizontal scroll, raw undefined/NaN/null/[object Object]/Invalid Date, elements off-screen right, console errors/warnings, HTTP >= 400, failed requests, document title and h1s: no horizontal scroll, no raw placeholder (only legit text: 'undefined' inside the prompt text, 'null' in History config diffs), no console error or failed request on any of the 484 loads
- Deep probe per route in 1280 light/dark and 390 dark: overlapping text boxes (clipped to their scroll/clip boxes), text cut without an ellipsis, light surfaces (luminance > 0.6) in dark theme, text contrast below 2.5:1: no light panel in dark, no text below 2.5:1, overlaps only content under the fixed phone tab bar, sticky headers and drawers (expected)
- Looked at: contact sheets of 32 phone screens (390 light), 6 desktop dark screens, dashboard/usage at 1280 light, model table (VM-1957 rows) 1280 light / 390 dark, project controller with the limit line (VM-1984) 1280 light / 390 dark, glossary hints (VM-1982: one at a time, inside the viewport, close on an outside tap) 1280/390, long Cyrillic project board/memory/search and workshop chat 390 dar…
- Not-found variants: unknown project, page, task, run, node, settings section, integrations tab: each names what is missing and links back
- Changed since the round-2 audit (git diff 8ca73317..HEAD -- packages/web/src, 31 files): Usage (VM-1989 stale slug), task cost (VM-1988), account priority card (VM-1990), notification routing (VM-1991), Rules panel (VM-1986/1987), glossary hints and labels (VM-1982/1992), model table research/design rows (VM-1957), Codex usage windows on Dashboard/Accounts/controller limit line (VM-1984: a stale …
- Other viewports: phone landscape 844x390 and 932x430 (touch, the VM-1634 frame), small phone 375x667, tablet portrait 820x1180 (touch) on Dashboard, Board, drawer, controller, run Live, Settings, Inbox, Usage, node page: layouts hold; the controller hides its chrome on open (S3)
- Simple mode (ui_mode simple, VM-1779) at 1280/390: navigation, More page, project tabs, Settings sections, project settings sections and the new-task form match SPEC; then switched back to expert
- Theme switching: OS light → dark without a reload, the sidebar theme toggle, theme-color meta (S2)
- Interactions: glossary hints one at a time and closing outside, task drawer by link and by click at 390/820/844/1280, New project dialog scrolls inside to Create on 390x844
- not covered: Setup wizard on a fresh master (the flows pass covers it)
- not covered: Live states (runs starting/ending) and error states (other passes)
- not covered: Keyboard/focus details (the a11y pass)

**states**

- Overlay crawler (.hunt/scripts/states/crawl.mjs) over 64 routes (dashboard, inbox, projects, board kanban/list/lanes/milestones, task page and drawer, runs and run tabs, controller, chats, memory, automations, workbench, runbooks, project settings sections, nodes, accounts, integrations, pipelines, usage, search, every global settings section, history, activity, jobs, templates) in 4 combos: 390 …
- Per overlay: sticking out of the viewport, controls not reachable (elementFromPoint after scrollIntoView), clipped or cut text, light surfaces in dark, raw keys/undefined, closing by Escape, outside click and Close/Cancel, console errors and HTTP >= 400 on opening; forms with fields submitted once empty; destructive confirmations opened and cancelled
- Visual review (contact sheets): about 80 distinct phone sheets at 390 dark, 30 desktop dialogs at 1280 light, 36 desktop overlays at 1280 dark: themed, fit the screen, buttons reachable, except D1
- Invalid input in 10 forms at 1280 light (secret name, token name, schedule cron, rule event, node rename, repo remote, MCP server name, memory entry without text); node rename and repo remote again at 390 dark (D3)
- Empty New task at 390 dark: 'The title is required.' in view, focus moves to Title with aria-invalid
- Command palette at 390 dark (queries, results fit, Enter navigates, console clean); scroll lock behind phone sheets (project settings, settings, board Filters, inbox): the page behind does not scroll
- Integrations › Add integration on every tab; glossary terms inside form labels (none found)
- not covered: Live-run dialogs (Limits… and other controls of a running session) and workbench terminal/browser panes: the seeded master has no connected node and no live run
- not covered: Page controls behind the open task drawer at 390 (the drawer is a full-screen sheet; by design)
- not covered: Destructive actions were not confirmed (only opened and cancelled); drag-and-drop states; tablet widths (768/1024); login and setup-wizard dialogs (the owner was already set up)

**pflows**

- Repos & Git: add a built-in repo (dialog, persisted after reload, header '1 repo'), edit merge target (saved as merge_to), remove (confirm dialog, gone after reload) at 1280 light and 390 dark — fine
- Danger zone: archive (Projects counts, Archived filter, sidebar 'All projects (4)'), delete → Trash → Restore (back as archived) — fine apart from PF1
- Project rename inline to 'Sync Music — 同步音乐 🎵' (CJK + emoji): title, sidebar, Projects, Dashboard, Inbox and Usage agree after reload — fine
- Pin/unpin from the project header and the Projects row menu, Alt+ArrowUp reorder in the sidebar, order kept after reload; a pinned project that is archived leaves the pinned list; Trash › Restore of an active pinned project brings it back active and still pinned — fine
- Danger zone (2nd pass): Delete project… (type the slug) → Projects › Trash (purge date shown) → Restore → active again, built-in workspace repo kept — fine
- Skills: New skill (inline SKILL.md editor with preview) → Create → 'Custom 1' after reload; enable for dev (saved at once, kept after reload); Delete (native confirm) → 'Custom 0' at 390 dark — fine
- Rules: per-mode rules saved twice (v1, v2), Versions with diffs, Revert v1 (confirm dialog) → v3 with v1's text after reload, at 1280 light and 390 dark — fine
- Prompts: 'What the run verifies before review' to Full → 'Save new version' → PROJECT pill and value kept after reload — fine
- Permissions: Dev runs tasks.create → deny, '1 unsaved permission change' bar → Save → kept after reload (nav badge 'Permissions 1', 'Dev runs (1 changed)' at 390 dark) — fine
- Tools: add ripgrep needs Save in the unsaved bar; after Save 'Added here 1' after reload — fine. MCP: per-mode switch saves at once and is kept after reload — fine
- Registry: Container registry → none (unsaved bar) → Save → kept after reload → back to the default — fine
- Memory: create a Fact with Cyrillic/CJK title, markdown body and tags; search in CJK, Cyrillic and English; Edit at 390 dark (kept after reload); Mark stale; Supersede dialog; Delete with confirm; kind chips write ?kinds= and survive a reload — fine (memory entries have no pin/unpin: only the project state is pinned, by design)
- Pipelines (project): create with validation ('Name: expected a lower-case name such as deploy-web'), http step run succeeded, edit to a 404 URL → v2 run failed with 'HTTP 404, expected 200', listed on the global page, delete at 390 dark — fine apart from PF2
- Pipelines (global): New pipeline form → Create, Test (dry-run plan 'ready to run', step and env list), Run dialog → run page live → succeeded, Runs view after reload, Delete — PF2
- Runbooks (/projects/tcl-tv-cleanup/runbooks): add with a non-Latin name (input validation 'The steps use {{host}} — add it as an input.' is clear), edit via the row menu at 390 dark (v2 after reload), run without a node → clear 'No node can take the run' in the dialog — fine
- Chats: chats live in the Controller tab now ('Chats moved to the Controller tab'); New chat dialog (provider, model, effort, node, first message) → Start chat without a live node → 'No node can take the run: pi5-master: unreachable.' in the dialog, text kept; controller message without a node → same refusal under the composer at 1280 and 390 — fine. Chats have no rename/archive/delete by design (…
- Workbench: Files of a project without repos ('No repositories … Repos') and with an external repo and no ready node ('No node is ready: files come from a node's copy … Open node'); Containers with the only node unreachable ('containers are unknown') — fine
- Skills: 'Override in this project' on built-in merge-resolution → override v1 (Built-in 13, Overrides 1), edit → Save v2 → after reload v2 with 'Diff vs built-in', 'Reset to built-in' and the inherited merge mode — fine
- not covered: End chat / chat merge of a live chat: no node could start one on this master (seed node unreachable, no live node on 3109)
- not covered: Runbook run on a real node and its run page; pipeline node/ssh/docker targets (need a node or a test machine)
- not covered: Project description: no editor exists after creation (see suspicions), so no edit flow to test
- not covered: Dark-theme passes at 1280 and light at 390 for every screen (each flow ran at 1280 light and/or 390 dark only)

<!-- END report.py -->

## Checked and fine (no finding)

**Live updates**
- The run page follows a run from starting to running to succeeded: status, Live tab, composer, transcript and cost.
- Board columns follow runs, and node metrics update live.
- Inbox items raised or answered elsewhere update the badges and lists.
- When a node dies mid-run, every open page shows it unreachable within about 60 s, and the run page warns "node
  offline" (the VM-1233 fix holds).
- After a master restart or reconnect the app invalidates every query (`events.tsx:131`), so events missed while
  offline are refetched.
- The controller chat works end to end on the replay node.
- Six runs started at once show up and end in the Runs list, on the Dashboard and on the run page without a reload;
  only the header lags (VM-2050).
- Run now › Dev from the phone header opens the new run's page. Stop › Finish and stop shows "finishing SHO-2" with
  Cancel and ends as "succeeded · finished on request".
- Switching the theme with the sidebar toggle re-themes every page at once; a reload looks the same.

**Edits and drafts**
- Two devices editing one task get a clear 409 message, and no update is lost.
- Unsent text survives live updates in:
  - the inbox note, task note and chat composer
  - board search and memory search
  - a half-typed New task dialog
- VM-1815 did not come back.

**Error states**
- Failed writes (New project, New task, settings save with 500 and 409, Run now, inbox answer, task Start) show a
  clear error and keep the input.
- Double submits on a slow network create no duplicates (project, task, note, API token).
- Unknown task, run and node URLs show proper not-found states.

**Bulk data**
- Runs (180), Memory (120) and Activity page correctly.
- The scroll position survives answering an inbox card, and the phone kanban's column strip stays sticky.
- Every bulk screen loads in under 1.1 s.

**Full sweep**
- 121 routes at 1280/390 in light and dark (484 captures) showed no horizontal scroll, no raw placeholders, no light
  panels in dark, no console errors and no HTTP ≥ 400 apart from the findings.
- The web changes since round 2 showed no other regression.

**Not bugs**
- The Projects Sort select is named "Sort"; the part-1 suspicion "SortPriorityNameNewest" was a misreading.
