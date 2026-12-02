#!/usr/bin/env python3
"""Builds the controller batch of the VM-350 UI audit (run 01M8TDH4): the findings this run could not file itself
(research runs may create 10 tasks). Sources: run 01M8TA32's blocks in UI-AUDIT-2026-12-pending.md and run 01M8TB1F's
items in pending/tasks-<group>.json, deduplicated and grouped (bugs one each, cosmetics per screen).
Writes pending/tasks-batch.json (for file.py) and pending/bulk-batch.json (for `vibem task bulk -f`)."""
import json, re, os
HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, '../../..'))
md = open(os.path.join(HERE, '../UI-AUDIT-2026-12-pending.md')).read()
PROJECT = '01M8KQ8ZPWCH0EG319J23WADPP'
MS = {'M5': '01M8KQ9K1XMPT1W2Q1YCQ4VKGV', 'M6': '01M8KQ9T9K5BH1RYMV36QH05B0', 'M7': '01M8KQ9TEF61FPD1DB4K783WZX',
      'M8': '01M8KQ9TK7BNXQAK50PF29BX4V'}
E2E = 'e2e at 1280 and 390 (light and dark)'

def block(bid):
    """Body of a 01M8TA32 block (without its heading and the 'Screenshots: re-take' line)."""
    m = re.search(r'^## ' + re.escape(bid) + r' —[^\n]*\n(.*?)(?=^## |\Z)', md, re.M | re.S)
    body = m.group(1)
    body = re.sub(r'\n?Screenshots: re-take[^\n]*\n?', '\n', body)
    return body.strip()

def ta_items(bid, keep=None):
    """Checklist lines of a 01M8TA32 block (1-based `keep` selects)."""
    items = re.findall(r'^- \[ \] .*$', block(bid), re.M)
    return [x for i, x in enumerate(items, 1) if keep is None or i in keep]

_tb = {}
def tb(group, idx):
    if group not in _tb:
        _tb[group] = json.load(open(os.path.join(HERE, 'pending', f'tasks-{group}.json')))
    return _tb[group][idx]

def tb_items(group, idx, keep=None):
    """Checklist items of a 01M8TB1F cosmetic group (each '- [ ] **title** …' with its detail text)."""
    d = tb(group, idx)['description']
    parts = re.split(r'\n(?=- \[ \] )', d)
    items = [p.strip() for p in parts if p.startswith('- [ ] ')]
    items = [re.split(r'\n\n', x)[0] for x in items]
    return [x for i, x in enumerate(items, 1) if keep is None or i in keep]

def tb_desc(group, idx):
    d = tb(group, idx)['description']
    return re.split(r'\n\nAcceptance:', d)[0].strip()

S = 'docs/research/ui-audit-2026-12/'
B = S + 'batch/'
items = []
def add(title, prio, ms, labels, desc, acc, shots, typ='bug'):
    items.append(dict(title=title, type=typ, priority=prio, milestone=ms, labels=labels,
                      description=desc.strip() + f'\n\nFound by the UI audit VM-350 (report docs/research/UI-AUDIT-2026-12.md; seeded throwaway master, scripts/seed-ui.mjs; filed from the run-01M8TDH4 batch).',
                      acc=acc, shots=shots))

# ---------- bugs (one each) ----------
add("Dashboard on a fresh instance: empty Nodes/Accounts cards offer no action; Live runs text contradicts 'Scheduler is off'",
    2, 'M5', ['ui', 'dashboard'], block('G4'),
    [f'{E2E} on an empty master: Nodes and Accounts cards offer Add node / Add account; the Live runs empty text names the first real blocker'],
    [[S + 'G4-dashboard-empty.png', 'dashboard-empty-no-actions'], [B + 'empty-dashboard-light-d.png', 'dashboard-empty-light-1280']])
add("Usage KPIs disagree: 'Succeeded' counts stopped chat/controller sessions as failed runs, and the two tiles count 'ended runs' differently",
    2, 'M8', ['ui', 'usage'],
    "Two counting bugs in the same KPI row of Usage `/usage` (all ranges, all viewports):\n\n**1. Succeeded rate** (run 01M8TB1F):\n" + tb_desc('F', 0) +
    "\n\n**2. Ended-run counts** (run 01M8TA32):\n" + block('E2').split('\nAcceptance:')[0],
    ['unit test of the Usage KPI model: stopped chat/controller sessions are not failures; one ended-run count feeds both tiles (or the label says "timed runs")', f'{E2E}: usage KPI tiles agree with the runs list'],
    [[S + 'E2-usage-ended-runs.png', 'usage-ended-runs-tiles'], [B + 'usage-light-d.png', 'usage-kpis-light-1280']])
add(tb(D:='D', 2)['title'], 2, 'M5', ['ui', 'repos'], tb_desc('D', 2),
    tb('D', 2)['acc'], [[B + 'empty-repos-light-d.png', 'repos-workspace-remove-button']])
add("Containers: 'No containers … on any node right now' while the project's run is active and its only node is unreachable (and with no node at all)",
    3, 'M5', ['ui', 'containers'],
    tb_desc('D', 1) + '\n\nSame screen on a fresh instance (run 01M8TA32): ' + ta_items('G-empty-polish', [2])[0][6:],
    [f'{E2E}: with an unreachable node the Containers tab says the node cannot be asked (not "none"); with no node it says a node is needed (Add node)'],
    [[B + 'containers-run-light-d.png', 'containers-none-node-unreachable'], [B + 'empty-containers-light-d.png', 'containers-empty-instance']])
add("Not-found states are inconsistent: node, task and run 404s, an unknown settings section or ?setting= key",
    3, 'M5', ['ui', 'web'],
    block('G5').split('\nAcceptance:')[0] + '\n\nMore detail (run 01M8TB1F):\n- ' + tb_desc('G', 5).replace('\n', '\n  ') +
    '\n- ' + tb_items('E', 3, [10])[0][6:],
    [f'{E2E}: unknown node, task, run, settings section and ?setting= key use the shared not-found card (or a notice) with a link back; the URL shows the section actually rendered'],
    [[S + 'G5-node-not-found.png', 'node-not-found-bare-text'], [B + 'run-not-found-light-d.png', 'run-not-found-repeated'], [B + 'task-not-found-light-d.png', 'task-not-found-drawer'], [B + 'settings-bogus-light-d.png', 'settings-unknown-section-general']])
add(tb('D', 5)['title'], 3, 'M5', ['ui', 'controller'], block('G6').split('\nAcceptance:')[0] + '\n\n' + tb_desc('D', 5),
    [f'{E2E} on an empty master: no console error or failed request on /controller before the first session'], [])
add("First self-test of a fresh install is labelled '(upgrade)'; '1 warnings'; outbox lag '— 0 events behind'; raw ISO times in Diagnostics",
    3, 'M8', ['ui', 'diagnostics'],
    block('G7').split('\nAcceptance:')[0] + '\n\nAlso (run 01M8TB1F): ' + tb_items('G', 7, [3])[0][6:],
    ['unit tests of the doctor trigger (first start) and the texts (plurals, no lag)', f'{E2E}: Activity and Diagnostics on an empty master show "first start", correct plurals and formatted times'],
    [[S + 'G7-diagnostics-first-selftest.png', 'diagnostics-first-selftest-upgrade']])
add("Project header on an empty project blames the scheduler and offers Run now although nothing can start",
    3, 'M5', ['ui', 'projects'], block('G11').split('\nAcceptance:')[0],
    [f'{E2E}: an empty project shows the first real blocker (no tasks / node / account) and a disabled Run now with the reason; seeded projects unchanged'],
    [[S + 'G11-empty-project-header.png', 'empty-project-header'], [B + 'empty-header-light-d.png', 'empty-project-header-light-1280']])
add("Automations execution log: the failure reason is truncated with no tooltip ('…answe' hides 'answered 502')",
    3, 'M5', ['ui', 'automations'], block('D2').split('\nAcceptance:')[0],
    [f'{E2E}: the full failure reason is visible (wrap / expand) or in a title'], [[S + 'D2-automations.png', 'automations-log-reason-cut']])
add(tb('B', 3)['title'], 3, 'M5', ['ui', 'board'], tb_desc('B', 3), tb('B', 3)['acc'],
    [[B + 'newtask-empty-light-d.png', 'new-task-empty-title-light-1280'], [B + 'newtask-empty-light-p.png', 'new-task-empty-title-light-390']])
add(tb('D', 6)['title'], 3, 'M5', ['ui', 'controller', 'chats'], tb_desc('D', 6), tb('D', 6)['acc'], [])
add(tb('F', 3)['title'], 3, 'M5', ['ui', 'accounts', 'a11y'], tb_desc('F', 3), tb('F', 3)['acc'],
    [[B + 'add-account-light-d.png', 'add-account-method-list']])
add(tb('G', 4)['title'], 3, 'M5', ['ui', 'settings', 'git'], tb_desc('G', 4), tb('G', 4)['acc'],
    [[B + 'git-providers-light-d.png', 'git-providers-builtin-5-projects']])
add("Settings: small bugs — Tools 'Check for updates' disabled without a reason, Skills list a 300 px inner scroller on phones, MCP drawer disabled selects look editable and the drawer is not a dialog",
    3, 'M5', ['ui', 'settings'], 'Screens: Settings › Tools `/settings?section=tools`, Skills `?section=skills` (390) and the MCP edit drawer `?section=mcp`, light and dark (UI audit VM-350).\n\n' + '\n'.join(ta_items('F3', [2, 3, 4])) + '\n\n(UI audit VM-350, run 01M8TA32; the section-strip item went to VM-353.)',
    [f'{E2E}: Check for updates says why it is disabled; the Skills list is not an inner scroller on phones; disabled MCP drawer selects look disabled and the drawer has role=dialog/aria-modal'],
    [[S + 'F3-skills-phone-scroller.png', 'skills-phone-inner-scroller']])

# ---------- cosmetics (one task per screen) ----------
def cos(title, ms, labels, intro, lines, acc, shots):
    add(title, 3, ms, labels + ['polish'], intro + '\n\n' + '\n'.join(lines), [acc], shots)
cos('Project header: cosmetics (every project tab)', 'M5', ['ui', 'projects'],
    'Screen: project header on every project tab `/projects/<slug>/*` (UI audit VM-350). Cosmetic checklist:',
    ta_items('Header'), f'{E2E} of Shop, the long-name project and the workshop: every item above holds',
    [[S + 'Header-long-name-icons.png', 'project-header-long-name-icons']])
cos('Board and Milestones: cosmetics (toolbar, Lanes panel on phones, List, drawer, milestone cards, dialog buttons)', 'M5', ['ui', 'board'],
    'Screens: Board `/projects/<slug>/board` (Kanban, Lanes, List; drawer, Board settings popover) and Milestones `/projects/<slug>/milestones` (UI audit VM-350). Cosmetic checklist:',
    ta_items('Board') + tb_items('B', 4, [1, 3, 4]) + tb_items('B', 6),
    f'{E2E} of the board views, drawer, Board settings and Milestones (+ New milestone / New task dialogs): every item above holds',
    [[S + 'Board-phone-toolbar.png', 'board-phone-toolbar'], [B + 'milestones-light-d.png', 'milestones-light-1280'], [B + 'milestones-dark-p.png', 'milestones-dark-390']])
cos('Controller, Chats, workshop chat and Workbench files/repos: cosmetics', 'M5', ['ui', 'controller', 'chats'],
    'Screens: project/global Controller, Chats (list, New chat dialog), workshop Chat tab `/projects/tcl-tv-cleanup/chats`, Repos and Workbench Files (UI audit VM-350). Cosmetic checklist:',
    ta_items('ControllerCosmetics', [1]) + ['- [ ] ' + block('ChatsDialog').split('Acceptance:')[0].strip()] + ta_items('G-empty-polish', [1]) + tb_items('D', 7, [2]) + tb_items('D', 8, [1, 3, 4]),
    f'{E2E} of the controller (before and after the first message), Chats (empty, list, New chat), workshop Chat, Repos and a file in Files: every item above holds',
    [[S + 'ControllerCosmetics-phone.png', 'controller-phone'], [S + 'ChatsDialog-new-chat.png', 'new-chat-dialog-fields'], [S + 'Gpolish-chats-empty-box.png', 'chats-empty-box'], [B + 'workshop-chat-light-d.png', 'workshop-chat-tab']])
cos('Automations tab (rules, schedules, environments): cosmetics', 'M5', ['ui', 'automations'],
    'Screen: Project › Automations `/projects/<slug>/automations` and its dialogs (UI audit VM-350). Cosmetic checklist:',
    ta_items('Automations') + tb_items('E', 3, [4]),
    f'{E2E} of project-automations and the rule/schedule/environment dialogs: every item above holds',
    [[S + 'D2-automations.png', 'automations-tab']])
cos('Project Settings: cosmetics (MCP context, danger zone, setting rows, secrets, delete dialog, search placeholder)', 'M5', ['ui', 'settings'],
    'Screen: Project › Settings `/projects/<slug>/settings?section=…` (UI audit VM-350). Cosmetic checklist:',
    ta_items('ProjectSettings') + tb_items('E', 3, [1, 5, 7, 8, 9]),
    f'{E2E} of every project settings section: every item above holds',
    [[S + 'ProjectSettings-danger-phone.png', 'project-settings-danger-phone']])
cos('Memory: cosmetics (orange decision tag, phone chip row)', 'M5', ['ui', 'memory'],
    'Screen: Project › Memory `/projects/<slug>/memory` (UI audit VM-350). Cosmetic checklist:',
    ta_items('Memory'), f'{E2E} of project-memory: every item above holds', [[S + 'Memory-decision-pill.png', 'memory-decision-pill']])
cos('Workshop Runbooks: cards stretch to the tallest, schedule policy shown for on-demand runbooks', 'M5', ['ui', 'workshop'],
    'Screen: `/projects/tcl-tv-cleanup/runbooks` (UI audit VM-350).',
    ['- [ ] ' + block('Runbooks').split('Acceptance:')[0].strip()], f'{E2E} of workshop-runbooks: cards size to content; the policy switch only with a schedule',
    [[S + 'Runbooks-cards.png', 'runbook-cards']])
cos('Global Settings sections: cosmetics (All keys, Automations, Skills, Notifications, Diagnostics, Packages, Prompt builder, MCP, Preview DNS, General, Git, Security, Registry, Tools)', 'M5', ['ui', 'settings'],
    'Screens: global Settings `/settings?section=…` (UI audit VM-350). Cosmetic checklist:',
    ta_items('SettingsCosmetics') + tb_items('G', 6) + tb_items('G', 7, [1, 2, 4, 5]) + tb_items('G', 8, [2, 3, 7, 8, 9]),
    f'{E2E} of each settings section (with a danger switch on for Security): every item above holds',
    [[S + 'SettingsCosmetics-automations.png', 'settings-automations'], [B + 'security-light-d.png', 'settings-security-banner']])
cos('Nodes, node page and Add node dialog: cosmetics', 'M7', ['ui', 'nodes'],
    'Screens: Nodes `/nodes`, node page `/nodes/<id>/<tab>`, Add node dialog (UI audit VM-350; check against VM-363 before fixing the Settings tab). Cosmetic checklist:',
    ta_items('Nodes') + tb_items('F', 4, [1, 2, 3, 4, 5, 6, 7, 9]),
    f'{E2E} (+1920) of nodes, every node tab and the Add node dialog: every item above holds',
    [[S + 'Nodes-add-node-dialog.png', 'add-node-dialog']])
cos('Jobs: cosmetics (light log panel, phone cards, table headers, progress text)', 'M8', ['ui', 'jobs'],
    'Screen: Jobs `/jobs` and the job drawer (UI audit VM-350). Cosmetic checklist:',
    ta_items('Jobs'), f'{E2E} of jobs and the drawer (running and failed job): every item above holds',
    [[S + 'Jobs-drawer-light.png', 'jobs-drawer-light-log']])
cos('Usage and Accounts: cosmetics (expensive runs columns, chart labels, mono ids, project select, limit cells, secret names)', 'M8', ['ui', 'usage', 'accounts'],
    'Screens: Usage `/usage` and Accounts `/accounts` (UI audit VM-350). Cosmetic checklist:',
    ta_items('UsageAccounts') + tb_items('F', 6, [2]) + tb_items('F', 7),
    f'{E2E} (+1920) of usage and accounts: every item above holds',
    [[S + 'UsageAccounts-usage-1920.png', 'usage-1920'], [B + 'usage-light-d.png', 'usage-light-1280']])

# ---------- follow-up research for the gaps ----------
add("UI audit follow-up: states the VM-350 audit could not cover (live node, Workbench files, setup wizard, PWA, long lists, 1440 px)",
    3, 'M5', ['ui', 'research', 'qa'],
    """Follow-up of VM-350 (report docs/research/UI-AUDIT-2026-12.md, section "Not covered"). The seeded throwaway master has no live node and no repo checkout, so these were not audited:
- Live states that need a connected node: Run › Live, Take over, Workbench Terminal and Browser streams, Containers with running containers, node live metrics (use the cluster test node in replay mode, VM-266, or a route-mocked node).
- Workbench Files: tree, file viewer, diff vs main, image compare (needs a project with a checked-out repo).
- First-run setup wizard (before the owner password is set), Login lockout, PWA install and notification-permission flows (M6).
- Very long lists (hundreds of tasks, runs, inbox items, memory entries) and very long free text in every field (titles, labels, node names, URLs).
- Live updates over time: WS events fading in, list reordering under the cursor, toasts.
- 1440 px for every screen (only 1280/1920 were shot) and 1920 light.
Method and tools: docs/research/ui-audit-2026-12/ (shoot.mjs, verify.mjs, start-master.sh, reviewer-brief.md). Mind the run guard: a research run may create 10 tasks; hand the rest to the controller as a `vibem task bulk` file (see build-batch.py).""",
    ['every gap listed is checked at 1280 and 390, light and dark, or listed as still not covered with the reason', 'findings filed as tasks with screenshots (bugs one each, cosmetics per screen), no duplicates'],
    [], typ='research')

for it in items:
    for s, _ in it['shots']:
        assert os.path.exists(os.path.join(REPO, s)), s
json.dump(items, open(os.path.join(HERE, 'pending', 'tasks-batch.json'), 'w'), indent=1, ensure_ascii=False)
ops = [{'op': 'create', 'project_id': PROJECT, 'ref': f'audit-{i + 1}',
        'task': {'title': it['title'], 'description': it['description'] + "\n\nScreenshots: in git under docs/research/ui-audit-2026-12/ (see pending/tasks-batch.json 'shots'); once attached, `vibem artifact ls --task <KEY>`.",
                 'acceptance': it['acc'], 'type': it['type'], 'status': 'backlog', 'priority': it['priority'],
                 'milestone_id': MS[it['milestone']], 'labels': it['labels']}} for i, it in enumerate(items)]
json.dump({'ops': ops}, open(os.path.join(HERE, 'pending', 'bulk-batch.json'), 'w'), indent=1, ensure_ascii=False)
print(len(items), 'items;', sum(1 for i in items if 'polish' not in i['labels']), 'bugs')
for i, it in enumerate(items, 1):
    print(i, f"P{it['priority']}", it['milestone'], it['title'][:110], len(it['description']))
