"""Writes the VM-1598 phone artboards: standalone HTML with phone.css inlined (no server, no network, no script).
Run from anywhere:  python3 docs/design/proposals/VM-1598/build.py
Phone frames are drawn 1:1 in CSS px (448×998 Pixel 8 Pro unless marked). "Today" frames are band drawings of the
measured screens (tools/measure.mjs on a seeded master); "Proposed" frames are the redesign. Dark by default, light by
prefers-color-scheme."""
import ast
import re
from pathlib import Path

OUT = Path(__file__).resolve().parent
CSS = (OUT / 'phone.css').read_text()
# Icons: the lucide-style paths of the VM-1426 kit (same strokes as the product's lucide icons).
_src = (OUT.parent / 'VM-1426' / 'build.py').read_text()
P = ast.literal_eval(re.search(r'^P = (\{.*?^\})', _src, re.S | re.M).group(1))
P.update({
    'back': '<path d="m15 18-6-6 6-6"/>',
    'heart': '<path d="M19 14c1.5-1.5 3-3.2 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.8 0-3 .5-4.5 2-1.5-1.5-2.7-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4 3 5.5l7 7z"/>',
    'sliders': '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
    'image': '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-5-5L5 21"/>',
    'list': '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
    'move': '<path d="M5 9l-3 3 3 3M9 5l3-3 3 3M15 19l-3 3-3-3M19 9l3 3-3 3M2 12h20M12 2v20"/>',
    'stop': '<rect x="6" y="6" width="12" height="12" rx="1"/>',
    'wifi-off': '<path d="M2 8.8a15 15 0 0 1 4.2-2.6M10.7 5.1A15 15 0 0 1 22 8.8M5 12.9a10 10 0 0 1 5.2-2.7M16.8 10.7a10 10 0 0 1 2.2 2.2M8.5 16.4a5 5 0 0 1 7 0M12 20h.01M2 2l20 20"/>',
    'shield': '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
})


def ic(name, cls='i'):
    return f'<svg class="{cls}" viewBox="0 0 24 24" aria-hidden="true">{P[name]}</svg>'


def page(title, lead, body):
    return f'''<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>VM-1598 · {title}</title><style>{CSS}</style></head>
<body><div class="doc"><h1>{title}</h1><p class="lead">{lead}</p>{body}</div></body></html>
'''


def col(cap, inner, note=''):
    return f'<div class="col"><div class="cap">{cap}</div>{inner}{note}</div>'


def phone(inner, size='', vp=None):
    vp = vp or {'': '448×998', 'p390': '390×844', 'p412': '412×915', 'land': '998×448'}[size]
    return f'<div class="phone {size}"><span class="vp">{vp}</span>{inner}</div>'


# ---------- "today": band drawings of measured screens ----------
def bands(rows, size=''):
    """rows: (label, px, kind); kind in chrome|banner|gap|content|nav. The content band takes the rest."""
    out = []
    total = {'': 998, 'p390': 844, 'p412': 915, 'land': 448}[size]
    rest = total - sum(px for _, px, kind in rows if kind != 'content')
    for label, px, kind in rows:
        px = rest if kind == 'content' else px
        style = '' if kind == 'content' else f' style="height:{px}px"'
        text = '' if px < 13 and kind != 'content' else f'<span>{label}</span><span class="px">{px}</span>'
        out.append(f'<div class="band {kind}"{style}>{text}</div>')
    return phone(f'<div class="bands">{"".join(out)}</div>', size)


# ---------- proposed UI pieces ----------
def bnav(on='proj', inbox=14):
    items = [('dash', 'Dashboard', 'dash'), ('inbox', 'Inbox', 'inbox'), ('proj', 'Projects', 'folder'),
             ('nodes', 'Nodes', 'server'), ('more', 'More', 'more')]
    h = ''
    for key, label, icon in items:
        badge = f'<span class="b">{inbox}</span>' if key == 'inbox' and inbox else ''
        h += f'<a class="{"on" if key == on else ""}">{ic(icon, "i i20")}{badge}{label}</a>'
    return f'<nav class="bnav">{h}</nav>'


def topbar(title, sub=None, needs=6, back=True, extra='', menu=True, count=None):
    s = ''
    if sub:
        c = f' <span class="c">{count}</span>' if count else ''
        s = f'<span>{sub}{c} {ic("down", "i i12")}</span>'
    b = f'<span class="ib">{ic("back", "i i20")}</span>' if back else ''
    n = f'<span class="needs">{ic("inbox", "i i14")}{needs}</span>' if needs else ''
    m = f'<span class="ib">{ic("more-v", "i i20")}</span>' if menu else ''
    pad = '' if back else ' style="padding-left:12px"'
    return f'<header class="tb">{b}<div class="ttl"{pad}><b>{title}</b>{s}</div>{extra}{n}{m}</header>'


def strip(items, danger=False):
    parts = []
    for color, text in items:
        parts.append(f'<span class="it"><span class="sd" style="--c:var(--{color})"></span>{text}</span>')
    return f'<div class="strip{" danger" if danger else ""}">{"<span class=sep>·</span>".join(parts)}<span class="go">{ic("chev", "i i14")}</span></div>'


STATUS = [('yellow', 'Scheduler off'), ('red', 'pi5-master offline'), ('blue', '3 running')]


def card(key, prio, title, meta, cls='', owner=False):
    o = ' · <span class="ac">owner</span>' if owner else ''
    return (f'<div class="card {cls}"><div class="t"><span class="pr p{prio}">P{prio}</span>{title}</div>'
            f'<div class="m"><span class="k">{key}</span>{meta}{o}</div><span class="kebab">{ic("more-v")}</span></div>')


def gh(label, n, more=''):
    m = f'<span class="more">{more}</span>' if more else ''
    return f'<div class="gh">{label} <span class="c">{n}</span>{m}</div>'


def ann(top, text, left=False):
    return f'<span class="ann{" l" if left else ""}" style="top:{top}px">{text}</span>'


def board_toolbar(view='Kanban', count='1,455', filters=0):
    f = f'<span class="n">{filters}</span>' if filters else ''
    return (f'<div class="bar"><span class="sel">{ic("columns", "i i14")}{view}</span>'
            f'<span class="srch">{ic("search", "i i14")}Search<span class="cnt">{count}</span></span>'
            f'<span class="sq{" on" if filters else ""}">{ic("filter")}{f}</span><span class="sq acc">{ic("plus")}</span></div>')


def picker(active='In progress', stuck=False, counts=(1, 1, 37, '1,416')):
    opts = list(zip(('In progress', 'Review', 'To do', 'Done'), counts))
    h = ''.join(f'<span class="chip{" on" if label == active else ""}">{label} <span class="c">{n}</span></span>' for label, n in opts)
    return f'<div class="chips picker{" stuck" if stuck else ""}">{h}</div>'


TODO = [
    ('VM-1592', 1, 'Workflow v2 design: merge per task, cycle size, automatic parallelism, fewer settings', '<span>M27</span><span>research</span>', True),
    ('VM-1597', 1, 'Research: product improvements ranked by value/effort, for discussion with the owner', '<span>M27</span><span>research</span>', True),
    ('VM-1582', 2, 'Remove the self-update pipeline; prod updates only via deploy-prod.sh', '<span>M8</span><span>chore</span>', True),
    ('VM-1584', 2, 'internal docs: drop Gitea mirror/backup text, archive GITHUB-MIRROR/GITHUB-MOVE', '<span>M8</span><span>chore</span><span>#followup</span>', False),
    ('VM-1585', 2, 'Retire the prod-deploy button pipeline', '<span>M8</span><span>chore</span>', False),
    ('VM-1195', 3, 'External secret refs beyond integration credentials (pipelines, MCP env, accounts, git providers)', '<span>M21</span><span>feature</span><span>lane Z</span>', False),
    ('VM-1569', 2, 'Clone stall snapshot: capture processes, TCP sockets and network endpoints into the run\'s system log', '<span>M8</span><span>bug</span>', False),
    ('VM-1470', 3, 'Start a GitHub Actions workflow from VibeMachine (Nightly, release)', '<span>M22</span><span>feature</span>', False),
    ('VM-1216', 3, 'Live integration checks once the owner creates the test accounts', '<span>M21</span><span>chore</span>', False),
]


def todo_cards(n, start=0):
    return ''.join(card(k, p, t, m, owner=o) for k, p, t, m, o in TODO[start:start + n])


def board_list(n_todo=6, done=True):
    h = gh('In progress', 1)
    h += card('VM-1598', 1, 'Phone UX analysis (Pixel 8 Pro): content gets most of the screen', '<span>M23</span><span>design</span><span class="blue">● design run · 14 min</span>', 'live', True)
    h += gh('Review', 1)
    h += card('VM-1581', 2, 'Remove building VibeMachine node/run images on nodes; GHCR only', '<span>M8</span><span>feature</span><span class="yellow">test run</span>', 'rev', True)
    h += gh('To do', 37, '16 ready')
    h += todo_cards(n_todo)
    if done:
        h += gh('Done', '1,416', 'Show last 20')
    return f'<div class="list">{h}</div>'


def sheet(title, body, right=''):
    r = f'<span class="r">{right}</span>' if right else ''
    return f'<div class="scrim"></div><div class="sheet"><div class="grab"></div><h3>{title}{r}</h3>{body}</div>'


def opt(text, count='', on=False, icon=None, sub='', cls=''):
    i = ic(icon, 'i i20') if icon else ''
    s = f'<span><span>{text}</span><span class="sub">{sub}</span></span>' if sub else f'<span>{text}</span>'
    c = f'<span class="c">{count}</span>' if count != '' else ''
    return f'<div class="opt{" on" if on else ""}{" " + cls if cls else ""}">{i}{s}{c}</div>'


# =====================================================================================================================
FRAME_TODAY = [('app top bar', 53, 'chrome'), ('scheduler banner', 55, 'banner'), ('', 12, 'gap'),
               ('project name · Needs you · Pause · Run · ⋮', 44, 'chrome'), ('', 4, 'gap'),
               ('"Running: …" line (text overlaps)', 32, 'chrome'), ('', 4, 'gap'), ('project tabs (7, scroll)', 45, 'chrome'),
               ('', 24, 'gap')]


def a01():
    today = bands(FRAME_TODAY + [('tab content starts at 273 px (27 %) — before any toolbar', 0, 'content'), ('bottom nav', 53, 'nav')])
    expanded = phone(
        topbar('VibeMachine', 'Board', count='39') + strip(STATUS)
        + '<div class="scroll">' + board_toolbar() + picker() + board_list(5) + '</div>' + bnav()
        + ann(14, '48') + ann(52, '28 · scrolls away') + ann(84, 'page toolbar 48'))
    scrolled = phone(
        '<div class="scroll">' + picker('To do', True) + f'<div class="list" style="padding-top:6px">{todo_cards(9)}</div></div>' + bnav()
        + ann(12, 'only the status picker stays: 48'))
    sections = phone(
        topbar('VibeMachine', 'Board', count='39') + strip(STATUS) + '<div class="scroll">' + board_toolbar() + picker() + board_list(4) + '</div>' + bnav()
        + sheet('VibeMachine', ''.join([
            opt('Controller', '3 chats', icon='bot'), opt('Board', '39 open', True, 'columns'), opt('Runs', '3 live', icon='zap'),
            opt('Workbench', '', icon='term'), opt('Memory', '', icon='brain'), opt('Automation', '', icon='pipe'),
            opt('Settings', '', icon='gear'),
            '<div class="lbl">Other projects</div>',
            opt('Sync Music', '1 needs you', icon='folder'), opt('Shop', '', icon='folder'),
            opt('Квартирна бухгалтерія — облік комунальних платежів і лічильників', '', icon='folder')]), 'All projects'))
    status = phone(
        topbar('VibeMachine', 'Board', count='39') + strip(STATUS) + '<div class="scroll">' + board_toolbar() + picker() + board_list(4) + '</div>' + bnav()
        + sheet('Status', ''.join([
            opt('Scheduler is off', '', icon='pausec', sub='Runs start only manually (Run now).'),
            '<div class="acts" style="padding-top:0;padding-bottom:6px"><span class="btn sm" style="margin-left:32px;color:var(--yellow);border-color:var(--yellow)">Turn on</span></div>',
            opt('pi5-master unreachable', '', icon='wifi-off', sub='Last seen 7 min ago · 3 runs wait for it'),
            '<div class="acts" style="padding-top:0;padding-bottom:6px"><span class="btn sm" style="margin-left:32px">Open node</span></div>',
            opt('3 runs running', '›', icon='zap', sub='test VM-1581 · research · design VM-1598'),
            opt('Master health: 3 checks', '›', icon='heart', sub='Opens Settings › Health')])))
    menu = phone(
        topbar('VibeMachine', 'Board', count='39') + strip(STATUS) + '<div class="scroll">' + board_toolbar() + picker() + board_list(4) + '</div>' + bnav()
        + sheet('VibeMachine', ''.join([
            '<div class="acts" style="padding:0 16px 8px"><span class="btn pri grow">' + ic('play') + 'Run now</span><span class="btn">dev ▾</span><span class="btn">' + ic('pause') + 'Pause</span></div>',
            opt('Search', '', icon='search'), opt('Rename…', '', icon='pencil'), opt('Pin to the sidebar', '', icon='pin'),
            opt('Copy link', '', icon='ext'), opt('Project settings', '', icon='gear')]), '<span class="mono tx3">vibe-machine</span>'))
    global_tb = phone(
        topbar('Inbox', None, needs=0, back=False, extra=f'<span class="ib">{ic("search", "i i20")}</span><span class="ib">{ic("heart", "i i20")}<span class="dot"></span></span>', menu=True)
        + strip([('yellow', 'Scheduler off'), ('red', 'pi5-master offline')])
        + '<div class="scroll"><div class="empty" style="margin-top:120px"><b>Global pages</b>Title, search, health (dot) and ⋮ (Select, theme, sign out). No "live" pill: the strip says "Reconnecting…" when it is not live.</div></div>' + bnav('inbox'), 'p390')
    variant_b = phone(
        topbar('VibeMachine', 'pi5-master offline · scheduler off', needs=6)
        + '<div class="scroll">' + board_toolbar() + picker() + board_list(6) + '</div>'
        + '<nav class="bnav"><a>' + ic('bot', 'i i20') + 'Controller</a><a class="on">' + ic('columns', 'i i20') + 'Board</a><a>' + ic('zap', 'i i20') + 'Runs</a><a>' + ic('inbox', 'i i20') + '<span class="b">6</span>Needs you</a><a>' + ic('more', 'i i20') + 'More</a></nav>')
    body = '<div class="row">' + col('<b>Today</b> · every project tab', today,
        '<div class="today"><b>229 px</b> of fixed chrome on every project tab (app bar 53, scheduler banner 55, sticky project block 141) plus 24 px of padding: the tab content starts at <b>273 px</b>. The name is said twice ("VibeMachine" in the app bar and in the header). Nothing collapses on scroll: the sticky block stays, the banner stays.</div>') \
        + col('<b>Proposed</b> · top of the page', expanded,
        '<div class="target">One <b>48 px</b> top bar: back, project name with the section ("Board 39 ▾" opens the section sheet), Needs you, ⋮. Banners and the "Running" line become one <b>28 px</b> status strip. The page toolbar is one row. The page content starts at <b>~130 px</b>.</div>') \
        + col('<b>Proposed</b> · after scrolling down', scrolled,
        '<div class="target">Scrolling down hides the top bar, the strip and the toolbar (scrolling up brings them back, like Chrome\'s URL bar). Only the page\'s own sticky line stays (here the status picker, 48 px). Content: <b>≥ 85 %</b>.</div>') \
        + '</div><div class="row" style="margin-top:28px">' \
        + col('Section sheet (tap "Board 39 ▾")', sections, '<ul class="why"><li>The 7 tabs of VM-1440 with their counts, plus a quick switch to other projects.</li><li>Replaces the 45 px tab row (and the hidden "Memo…" tabs at the edge).</li></ul>') \
        + col('Status sheet (tap the strip)', status, '<ul class="why"><li>Each item has the full text and its action. The strip itself has no buttons: one line, no wrapping.</li><li>Danger switches stay red and always show (07-states).</li></ul>') \
        + col('Project menu (⋮)', menu, '<ul class="why"><li>Run now (with its mode) and Pause move here from the header: rare actions, big targets.</li></ul>') \
        + '</div><div class="row" style="margin-top:28px">' \
        + col('Global pages (390×844)', global_tb) \
        + col('Open question Q1 · variant B: a project bottom nav', variant_b,
              '<ul class="why"><li>Inside a project the bottom nav switches to its sections (Controller · Board · Runs · Needs you · More); the global places move to More.</li><li>One tap between sections, but the global nav changes under the thumb. <b>Recommended: A</b> (section sheet).</li></ul>') \
        + '</div>'
    return page('01 · Phone frame: one top bar, one status line, sections in a sheet',
                'Every phone page gets the same frame. It replaces the app top bar, the banners, the project header and the tab row. Drawn at 448×998 (Pixel 8 Pro, Chrome, URL bar scrolled away) unless marked.', body)


BOARD_TODAY = FRAME_TODAY + [('view switch Kanban/List/Lanes/Milestones', 48, 'chrome'), ('', 8, 'gap'),
                             ('search · Filters · Board · +', 40, 'chrome'), ('', 12, 'gap'), ('"Lanes: 1 open" strip', 36, 'chrome'),
                             ('', 12, 'gap'), ('column tabs To do/In progress/Review/Done', 46, 'chrome'), ('column frame', 19, 'gap'),
                             ('3 cards (108–126 px each) — 3 of 37 To do · 45 % · this box scrolls by itself', 0, 'content'),
                             ('bottom nav', 53, 'nav')]


def a02():
    today = bands(BOARD_TODAY)
    prop = phone(
        topbar('VibeMachine', 'Board', count='39') + strip(STATUS)
        + '<div class="scroll">' + board_toolbar() + picker() + board_list(5) + '</div>' + bnav()
        + ann(190, 'first card at 213') + ann(940, '7 cards full, 8th in view'))
    scrolled = phone('<div class="scroll">' + picker('To do', True)
                     + f'<div class="list" style="padding-top:6px">{gh("To do", 37, "16 ready")}{todo_cards(9)}</div></div>' + bnav()
                     + ann(56, '9 cards · 85 % content'))
    p390 = phone(topbar('VibeMachine', 'Board', count='39') + strip(STATUS[:2])
                 + '<div class="scroll">' + board_toolbar() + picker() + board_list(4) + '</div>' + bnav(), 'p390')
    view = phone(topbar('VibeMachine', 'Board', count='39') + strip(STATUS) + '<div class="scroll">' + board_toolbar() + picker() + board_list(3) + '</div>' + bnav()
                 + sheet('View', ''.join([
                     opt('Kanban', '', True, 'columns', 'Grouped by status: In progress, Review, To do, Done'),
                     opt('List', '', icon='list', sub='Every task, newest first, sortable'),
                     opt('Lanes', '1 open', icon='layers', sub='Swimlanes of the open lanes'),
                     opt('Milestones', '23', icon='flag', sub='Plan order, pace, acceptance'),
                     '<div class="lbl">Cards</div>',
                     '<div class="acts" style="padding-top:2px"><div class="seg2"><span class="on">Compact</span><span>Comfortable</span></div></div>'])))
    filt = phone(topbar('VibeMachine', 'Board', count='39') + strip(STATUS) + '<div class="scroll">' + board_toolbar(filters=2) + picker() + board_list(3) + '</div>' + bnav()
                 + sheet('Filters', ''.join([
                     '<div class="lbl">Lane</div><div class="chips" style="flex-wrap:wrap"><span class="chip">Main stream</span><span class="chip on">Lane Z · AI, registry, MCP</span><span class="chip">Lane W</span></div>',
                     '<div class="lbl">Milestone</div><div class="acts" style="padding-top:2px"><span class="sel" style="flex:1">M27 Workflow v2: simpler work cycle</span></div>',
                     '<div class="lbl">Priority · type</div><div class="chips" style="flex-wrap:wrap"><span class="chip on">P1</span><span class="chip">P2</span><span class="chip">P3</span><span class="chip">bug</span><span class="chip">feature</span><span class="chip">design</span></div>',
                     '<div class="lbl">Show</div><div class="chips" style="flex-wrap:wrap"><span class="chip">Blocked & waiting 2</span><span class="chip">Owner tasks</span><span class="chip">Done older than 14 days</span></div>',
                     '<div class="acts"><span class="btn grow">Clear all</span><span class="btn pri grow">Show 4 tasks</span></div>']), 'Reset'))
    move = phone(topbar('VibeMachine', 'Board', count='39') + strip(STATUS) + '<div class="scroll">' + board_toolbar() + picker() + board_list(3) + '</div>' + bnav()
                 + sheet('VM-1592 · Workflow v2 design: merge per task…', ''.join([
                     '<div class="lbl">Move to</div>',
                     opt('In progress', '', icon='play'), opt('Review', '', icon='check'), opt('Done', '', icon='check'),
                     opt('Backlog', '', icon='box'), opt('Blocked…', '', icon='alert'),
                     '<div class="lbl">Run</div>', opt('Run this task now…', '', icon='zap'), opt('Pause after this', '', icon='pausec'),
                     opt('Open', '', icon='ext')])))
    swipe = phone(topbar('VibeMachine', 'Board', count='39') + strip(STATUS) + '<div class="scroll">' + board_toolbar() + picker('To do')
                  + '<div class="list">' + gh('To do', 37, '16 ready')
                  + '<div style="position:relative;border-radius:10px;overflow:hidden;background:var(--blue)"><div style="position:absolute;inset:0;display:flex;align-items:center;padding-left:18px;gap:8px;color:#06121f;font-weight:600">' + ic('play') + 'Start</div>'
                  + '<div style="transform:translateX(96px)">' + card(*TODO[0][:4], owner=True) + '</div></div>'
                  + '<div style="position:relative;border-radius:10px;overflow:hidden;background:var(--s3)"><div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:flex-end;padding-right:18px;gap:8px;font-weight:600">Move…' + ic('move') + '</div>'
                  + '<div style="transform:translateX(-110px)">' + card(*TODO[1][:4], owner=True) + '</div></div>'
                  + todo_cards(5, 2) + '</div></div>' + bnav())
    land_today = bands([('top bar', 59, 'chrome'), ('scheduler banner', 45, 'banner'), ('', 20, 'gap'), ('project name · meta · Needs you · Pause · Run now', 53, 'chrome'),
                        ('', 8, 'gap'), ('Running line', 17, 'chrome'), ('', 13, 'gap'), ('tabs', 40, 'chrome'), ('', 12, 'gap'), ('toolbar', 32, 'chrome'),
                        ('', 12, 'gap'), ('lanes strip', 28, 'chrome'), ('', 13, 'gap'), ('column headers', 40, 'chrome'), ('', 10, 'gap'),
                        ('cards start at 402 px: only their tops show (0 of 850 cards whole)', 0, 'content')], 'land')
    land = phone('<div style="display:flex;flex:1;min-height:0"><div class="rail">' + ''.join(f'<span class="ib">{ic(i, "i i20")}</span>' for i in ['dash', 'inbox', 'folder', 'server', 'more']) + '</div>'
                 + '<div style="flex:1;min-width:0;display:flex;flex-direction:column">'
                 + '<header class="tb"><div class="ttl" style="padding-left:8px;flex-direction:row;align-items:center;justify-content:flex-start;gap:10px"><b>VibeMachine</b><span>Board <span class="c">39</span> ' + ic('down', 'i i12') + '</span></div>'
                 + '<span class="srch" style="flex:0 1 260px">' + ic('search', 'i i14') + 'Search<span class="cnt">1,455</span></span><span class="sq" style="margin-left:6px">' + ic('filter') + '</span>'
                 + '<span class="sq acc" style="margin:0 6px">' + ic('plus') + '</span><span class="needs">' + ic('inbox', 'i i14') + '6</span><span class="ib">' + ic('more-v', 'i i20') + '</span></header>'
                 + strip(STATUS)
                 + '<div class="landb" style="padding-top:8px;padding-bottom:8px">'
                 + '<div class="lcol"><div class="h">In progress <span class="c">1</span></div>' + card('VM-1598', 1, 'Phone UX analysis (Pixel 8 Pro): content gets most of the screen', '<span>M23</span>', 'live') + '</div>'
                 + '<div class="lcol"><div class="h">Review <span class="c">1</span></div>' + card('VM-1581', 2, 'Remove building VibeMachine node/run images on nodes', '<span>M8</span>', 'rev') + '</div>'
                 + '<div class="lcol"><div class="h">To do <span class="c">37</span></div>' + todo_cards(3) + '</div>'
                 + '<div class="lcol"><div class="h">Done <span class="c">1,416</span></div>' + card('VM-1583', 2, 'Audit and remove dead build-on-node code', '<span>M8</span>') + card('VM-1580', 3, 'GHCR-only images in the cluster IT', '<span>M8</span>') + '</div>'
                 + '</div></div></div>', 'land')
    body = '<div class="row">' \
        + col('<b>Today</b> · Board › Kanban', today,
              '<div class="today">The first card starts at <b>494 px</b>; <b>3 of 37</b> To do cards fit (45 % content). Chrome stack: app bar 53 + banner 55 + project block 141 + view switch 48 + search row 40 + lanes strip 36 + column tabs 46 + 95 px of gaps = <b>494</b>. The column scrolls inside a fixed box, so scrolling never gives the cards more room. At 390×844: 2 cards, 33 %.</div>') \
        + col('<b>Proposed</b> · grouped list', prop,
              '<div class="target">The first card starts at <b>213 px</b> (today 494); <b>7 cards</b> are fully in view, the 8th partly (today 3). Content: <b>73 %</b> (today 45 %). In progress and Review come first (what moves now), then To do, and Done is folded ("Show last 20"). Compact cards are 60–78 px: P + title (2 lines), then key · milestone · type · lane.</div>') \
        + col('<b>Proposed</b> · scrolled', scrolled,
              '<div class="target">The page scrolls (no inner column scroll). The status picker sticks at the top and marks the group in view; tapping a chip jumps to its group. <b>9 cards</b>, 85 % content.</div>') \
        + '</div><div class="row" style="margin-top:28px">' \
        + col('390×844 (iPhone 15)', p390, '<div class="target"><b>6 cards</b> fully in view (today 2).</div>') \
        + col('View sheet (tap "Kanban ▾")', view, '<ul class="why"><li>Kanban / List / Lanes / Milestones and the card density in one sheet; replaces the 48 px view switch and the Board settings button.</li></ul>') \
        + col('Filters sheet', filt, '<ul class="why"><li>Lane, milestone, priority, type, blocked/owner: the lanes strip and every select move here. The Filters button shows how many are on; active ones also show as a 32 px chip line under the toolbar.</li></ul>') \
        + '</div><div class="row" style="margin-top:28px">' \
        + col('Card ⋮ (44 px target) or long press', move, '<ul class="why"><li>Move to a status, run now, pause after: a sheet with 48 px rows instead of a 28 px ⋮ menu.</li></ul>') \
        + col('Open question Q3 · swipe on cards', swipe, '<ul class="why"><li>Swipe right = the next status (Start / Review / Done), swipe left = Move… sheet; undo toast like the Inbox swipe (VM-928). Off by default if the owner prefers.</li></ul>') \
        + '</div><div class="row" style="margin-top:28px">' \
        + col('<b>Today</b> · landscape 998×448', land_today, '<div class="today">Landscape gets the desktop layout (width ≥ 768): the first cards start at <b>402 px</b> of 448 (column headers at 352): <b>no card</b> is whole.</div>') \
        + col('<b>Proposed</b> · landscape (touch screen, height &lt; 500)', land,
              '<div class="target">Rail + one 48 px bar (title, section, search, filters, +, Needs you, ⋮) + the strip; four columns side by side. <b>≥ 3 cards per column</b>; the bar hides on scroll like in portrait.</div>') \
        + '</div>'
    return page('02 · Board on a phone: a grouped list, one toolbar row',
                'Board › Kanban at 448×998 with the seeded project (1,455 tasks: 1 in progress, 1 in review, 37 to do, 1,416 done).', body)


def drawer_head(key='VM-1592', status=('ready', 'blue')):
    return (f'<header class="dh"><span class="ib">{ic("back", "i i20")}</span><span class="mono tx2" style="font-size:13px">{key}</span>'
            f'<span class="pill {status[1]}" style="margin-left:8px">{status[0]}</span><span style="flex:1"></span>'
            f'<span class="ib">{ic("ext", "i i20")}</span><span class="ib">{ic("pencil", "i i20")}</span><span class="ib">{ic("more-v", "i i20")}</span></header>')


DESC = ('<div class="sec"><h4>Description</h4><p>Owner request 2026-12-11 (global controller chat). Design the next version of the work cycle '
        '(dev → review → merge → test) for every VibeMachine user, not only this project. Fewer settings, faster feedback.</p>'
        '<p>Starting point: the controller\'s review of the current cycle (SPEC §6.1–6.5, §7, §17.35, CONFIG.md), attached as '
        '<span class="mono">workflow-review.md</span>.</p></div>')


def a03():
    today = bands([('header: key · status · ↗ ✎ ×', 48, 'chrome'), ('title (3 lines)', 72, 'content'),
                   ('Start · Mark done · Back to backlog · Block · Cancel (2 rows)', 106, 'chrome'),
                   ('Run this task now…', 56, 'chrome'), ('Pause after this', 56, 'chrome'), ('', 13, 'gap'),
                   ('Fields: 14 rows of label | value (Lane, Type, Priority, Source, Mode, Milestone, Labels, Owner review, Model override, Attempts, Created, Updated)', 392, 'chrome'),
                   ('Description starts at 780 px', 0, 'content')])
    facts = ('<div class="facts"><span class="fact"><span class="pr p1" style="margin:0">P1</span>research</span><span class="fact">M27 <b>Workflow v2</b></span>'
             '<span class="fact">Main stream</span><span class="fact">owner</span><span class="fact mono">0/3 attempts</span><span class="fact">any mode</span></div>')
    abar = (f'<div class="abar"><span class="btn pri grow">{ic("zap")}Run now…</span><span class="btn">{ic("play")}Start</span>'
            f'<span class="btn" style="width:44px;padding:0">{ic("more")}</span></div>')
    prop = phone(drawer_head() + '<div class="scroll"><div class="dbody"><h2>Workflow v2 design: merge per task, cycle size, automatic parallelism, fewer settings</h2>'
                 + facts + DESC
                 + '<div class="sec"><h4>Acceptance · 4</h4><ul><li>A proposal in docs/design with the cycle, settings kept and removed, and a migration.</li><li>Dev tasks in M27, ordered, each with acceptance.</li></ul></div>'
                 + '</div></div>' + abar)
    scrolled = phone(drawer_head() + '<div class="scroll"><div class="dbody">'
                     + '<div class="sec"><h4>Handoff</h4><p class="tx2" style="font-size:13px">Not started yet. Read SPEC §6.1–6.5 first; the merge-per-task idea changes how the run branch is handled at review.</p></div>'
                     + '<div class="sec"><h4>Notes · 2</h4><p style="font-size:13px"><span class="mono tx3">controller · 2 h ago</span><br>Keep the review gate as is until the owner answers the cycle-size question.</p></div>'
                     + ''.join(f'<div class="accrow"><span>{t} <span class="mono tx3">{n}</span></span>{ic("chev")}</div>' for t, n in
                               [('All fields', '14'), ('Runs', '0'), ('Attachments', '1'), ('Dependencies', '2'), ('History', '6')])
                     + '</div></div>' + abar)
    more = phone(drawer_head() + '<div class="scroll"><div class="dbody"><h2>Workflow v2 design: merge per task, cycle size, automatic parallelism, fewer settings</h2>' + facts + DESC + '</div></div>' + abar
                 + sheet('VM-1592', ''.join([opt('Mark done', '', icon='check'), opt('Back to backlog', '', icon='box'), opt('Block…', '', icon='alert'),
                                             opt('Pause after this', '', icon='pausec'), opt('Model override…', '', icon='sliders'), opt('Copy link', '', icon='ext'),
                                             opt('Cancel task…', '', icon='x', cls='danger')])))
    long = phone(drawer_head('KB-1', ('in progress', 'blue')) + '<div class="scroll"><div class="dbody"><h2>Імпорт показників лічильників з фото (OCR) та перевірка аномалій у споживанні води, газу й електроенергії за останні дванадцять місяців</h2>'
                 + '<div class="facts"><span class="fact"><span class="pr p1" style="margin:0">P1</span>feature</span><span class="fact">M2 <b>Лічильники</b></span><span class="fact mono">1/3 attempts</span></div>'
                 + '<div class="sec"><h4>Description</h4><p>Користувач фотографує лічильник; система розпізнає показник, порівнює з попереднім місяцем і позначає стрибки понад 40 %.</p></div></div></div>'
                 + f'<div class="abar"><span class="btn pri grow">{ic("eye") if "eye" in P else ic("zap")}Open run</span><span class="btn">{ic("check")}Review</span><span class="btn" style="width:44px;padding:0">{ic("more")}</span></div>', 'p390')
    body = '<div class="row">' \
        + col('<b>Today</b> · task drawer (already full screen)', today,
              '<div class="today">7 action buttons wrap into <b>4 rows (218 px)</b>; then a 14-row field table (392 px). The description, the part one reads, starts at <b>780 px</b>. Several field chips are under 44 px.</div>') \
        + col('<b>Proposed</b> · full-screen sheet', prop,
              '<div class="target">Header 52 px (back, key, status, open, edit, ⋮). Title, then the key facts as one wrap of chips (~64 px). The <b>description starts at ~225 px</b> (today 780). One sticky <b>action bar (60 px)</b> at the bottom: the primary action for the status (ready → Run now…, then Start) and ⋯ for the rest.</div>') \
        + col('<b>Proposed</b> · further down', scrolled,
              '<div class="target">Acceptance, handoff and notes in full; the long tail (all 14 fields, runs, attachments, dependencies, history) as 48 px rows that open in place.</div>') \
        + '</div><div class="row" style="margin-top:28px">' \
        + col('⋯ actions sheet', more, '<ul class="why"><li>The rare and destructive actions, 48 px rows, Cancel in red at the end.</li></ul>') \
        + col('Long Cyrillic title (390×844), in progress', long, '<ul class="why"><li>The title wraps in full (no cut); the action bar follows the status: in progress → Open run, Review.</li></ul>') \
        + '</div>'
    return page('03 · Task drawer: a full-screen sheet that starts with what you read', 'Board › a task (VM-1592, ready) at 448×998.', body)


def icard(kind, tone, title, ctx, opts=None, when='2 min ago', urgent=False):
    u = '<span class="pill red">urgent</span>' if urgent else ''
    o = ''
    if opts:
        for i, (k, t, rec) in enumerate(opts):
            o += f'<div class="ans{" rec" if rec else ""}"><span class="k">{k}</span>{t}{"<span class=r>★ recommended</span>" if rec else ""}</div>'
    return (f'<div class="icard" style="--c:var(--{tone})"><div class="top"><span class="pill {tone}">{kind}</span>{u}<span class="w">{when}</span></div>'
            f'<div class="q">{title}</div><div class="ctx">{ctx}</div>{o}</div>')


INBOX_ITEMS = [
    ('ig', '<b>VibeMachine</b> · VM-1598 Phone UX analysis'),
    ('c', icard('question', 'blue', 'Project sections on a phone: a sheet from the title, or a project bottom nav?', 'Design VM-1598 Q1. The sheet keeps one global nav; the bottom nav is one tap faster between sections.', [('A', 'Section sheet from the title', True), ('B', 'Project bottom nav', False)], '4 min ago')),
    ('ig', '<b>VibeMachine</b> · VM-1581 GHCR-only images'),
    ('c', icard('approval', 'ac', 'Publish v0.5.2 images to GHCR?', 'publish gate · the release pipeline pushes ghcr.io/vibemachine-hq/vibemachine:0.5.2 (multi-arch).', [('✓', 'Approve', False), ('×', 'Reject', False)], '11 min ago', True)),
    ('ig', '<b>Sync Music</b> · SM-1 Playlist sync'),
    ('c', icard('decision', 'yellow', 'Resume a broken sync from the last track or start over?', 'Resuming keeps 1,240 synced tracks; starting over takes ~40 min on the home connection.', None, '1 h ago')),
]


def inbox_list(items):
    return '<div class="list" style="gap:6px">' + ''.join(f'<div class="ig">{x}</div>' if k == 'ig' else x for k, x in items) + '</div>'


def inbox_bar(n=4, filters=0):
    f = f'<span class="n">{filters}</span>' if filters else ''
    return (f'<div class="bar"><div class="seg2"><span class="on">Needs me <span class="c">{n}</span></span><span>FYI <span class="c">10</span></span><span>All <span class="c">14</span></span></div>'
            f'<span class="sq{" on" if filters else ""}">{ic("filter")}{f}</span></div>')


def a04():
    today = bands([('app top bar', 53, 'chrome'), ('', 12, 'gap'), ('4 need you · 10 FYI · 4 urgent · Select', 44, 'chrome'), ('', 12, 'gap'),
                   ('All | Needs me | FYI', 48, 'chrome'), ('', 8, 'gap'), ('Project ▾ · Sort ▾', 44, 'chrome'), ('', 8, 'gap'),
                   ('Status ▾', 44, 'chrome'), ('', 12, 'gap'), ('type chips (12, scroll)', 48, 'chrome'), ('', 18, 'gap'),
                   ('project group header', 61, 'chrome'), ('task group header (2 lines)', 75, 'chrome'),
                   ('first item at 487 px · 1 of 14 fits · 46 %', 0, 'content'), ('bottom nav', 53, 'nav')])
    prop = phone(topbar('Inbox', None, needs=0, back=False, extra=f'<span class="ib">{ic("search", "i i20")}</span>') + strip([('red', 'pi5-master offline')])
                 + '<div class="scroll">' + inbox_bar() + inbox_list(INBOX_ITEMS) + '</div>' + bnav('inbox') + ann(132, 'first item at 173'))
    filt = phone(topbar('Inbox', None, needs=0, back=False) + '<div class="scroll">' + inbox_bar(filters=1) + inbox_list(INBOX_ITEMS[:2]) + '</div>' + bnav('inbox')
                 + sheet('Filter and sort', ''.join([
                     '<div class="lbl">Project</div><div class="acts" style="padding-top:2px"><span class="sel" style="flex:1">VibeMachine</span></div>',
                     '<div class="lbl">Status</div><div class="acts" style="padding-top:2px"><div class="seg2"><span class="on">Open</span><span>Answered</span><span>Archive</span></div></div>',
                     '<div class="lbl">Type</div><div class="chips" style="flex-wrap:wrap"><span class="chip on">Questions <span class="c">2</span></span><span class="chip">Decisions</span><span class="chip">Approvals <span class="c">1</span></span><span class="chip">Owner checks</span><span class="chip">Limits <span class="c">1</span></span><span class="chip">Health <span class="c">3</span></span><span class="chip">Updates <span class="c">1</span></span><span class="chip">Digest <span class="c">1</span></span></div>',
                     '<div class="lbl">Sort</div><div class="acts" style="padding-top:2px"><span class="sel" style="flex:1">Most urgent first</span></div>',
                     '<div class="lbl">Selection</div>', opt('Select items…', '', icon='check'),
                     '<div class="acts"><span class="btn grow">Clear</span><span class="btn pri grow">Show 2 items</span></div>']), 'Reset'))
    proj = phone(topbar('VibeMachine', 'Needs you', count='6') + '<div class="scroll">'
                 + '<div class="chips" style="padding-top:8px"><span class="chip x on">VibeMachine</span><span class="chip">Needs me <span class="c">1</span></span><span class="chip">FYI <span class="c">5</span></span></div>'
                 + inbox_list(INBOX_ITEMS[:4]) + '</div>' + bnav('inbox'))
    cyr = phone(topbar('Inbox', None, needs=0, back=False) + '<div class="scroll">' + inbox_bar(1) + inbox_list([
        ('ig', '<b>Квартирна бухгалтерія — облік комунальних платежів і лічильників</b> · KB-1'),
        ('c', icard('question', 'blue', 'Як округлювати суми до сплати: до копійок чи до гривні? This decides the invoice layout for every month.', 'Asked by dev run 3f2k…; the default applies in 2 days.', [('A', 'Round to kopecks (exact)', True), ('B', 'Round up to hryvnia', False)], '1 min ago', True))]) + '</div>' + bnav('inbox'), 'p390')
    empty = phone(topbar('Inbox', None, needs=0, back=False) + '<div class="scroll">' + inbox_bar(0) + f'<div class="empty">{ic("check", "i i20")}<b>Nothing needs you</b>10 FYI items are under FYI. New questions arrive here and as a badge on Inbox.</div></div>' + bnav('inbox', 0), 'p390')
    body = '<div class="row">' \
        + col('<b>Today</b> · Inbox', today,
              '<div class="today">Four rows of filters (counts, Show, Project+Sort, Status) and a row of 12 type chips: <b>334 px</b>. Then a project header and a two-line task header (136 px). The first question starts at <b>487 px</b>; <b>1 of 14</b> items fits (0 at 390×844). The project Inbox (Needs you) adds an "Active filters" row: first item at 543 px.</div>') \
        + col('<b>Proposed</b> · Inbox', prop,
              '<div class="target">One toolbar row: <b>Needs me · FYI · All</b> (with counts) and one Filters button (project, status, type, sort, select). One-line group headers ("project · task"). The first item starts at <b>~175 px</b> (today 487); ≥ 2 full question cards with their answers fit (≥ 3 FYI cards).</div>') \
        + col('Filter and sort sheet', filt, '<ul class="why"><li>Everything that was a row or a chip, with the counts. "Select" (bulk) moves here too.</li></ul>') \
        + '</div><div class="row" style="margin-top:28px">' \
        + col('Project inbox (header "Needs you 6")', proj, '<ul class="why"><li>The project filter is a removable chip; the top bar keeps the project so back returns to the board.</li></ul>') \
        + col('390×844 · Cyrillic + urgent', cyr) + col('390×844 · empty', empty) \
        + '</div>'
    return page('04 · Inbox: one toolbar row, the questions on the first screen', 'Global Inbox at 448×998 with 14 open items (4 need you).', body)


CHAT = ('<div class="msgs"><div class="day">Today</div>'
        '<div class="me"><span class="w">owner · 16:02</span>What is left for the v0.5.2 release, and can the Nightly run tonight?</div>'
        '<div class="tool">' + ic('check', 'i i14') + '<b>Bash</b> vibem task ls --milestone M8 --status ready</div>'
        '<div class="tool">' + ic('check', 'i i14') + '<b>Read</b> docs/RELEASING.md</div>'
        '<div class="ai"><p>Three tasks are left in M8: <code>VM-1582</code> (remove the self-update pipeline), <code>VM-1584</code> (internal docs) and <code>VM-1585</code> (retire the prod-deploy button). None blocks the release.</p>'
        '<p>The Nightly can run tonight: develop is green since 14:10. One thing needs you before the release: the GHCR publish approval.</p></div>'
        '<div class="ask"><div class="q">Publish v0.5.2 images to GHCR now?</div><div class="ans rec"><span class="k">A</span>Approve<span class="r">★ recommended</span></div><div class="ans"><span class="k">B</span>After the Nightly</div></div>'
        '<div class="meta">usage claude-opus-5-5 · 12 in · 840 out · $0.04 · turn finished 16:03</div></div>')


def comp(text='Message the controller'):
    return (f'<div class="comp"><span class="ib">{ic("plus", "i i20")}</span><span class="in">{text}</span>'
            f'<span class="send">{ic("paper", "i i20")}</span></div>')


def a05():
    today = bands(FRAME_TODAY + [('chat picker "Controller · 3 chats" · +', 44, 'chrome'), ('', 8, 'gap'),
                                 ('session bar: sleeping · 106k · All 5 · ☰ · ⋯', 53, 'chrome'), ('red "Node offline" line', 48, 'chrome'), ('', 8, 'gap'),
                                 ('conversation 362 px · 36 %', 0, 'content'), ('composer + hint', 149, 'chrome'), ('bottom nav', 53, 'nav')])
    prop = phone(topbar('VibeMachine', 'Controller', count='sleeping') + strip([('red', 'pi5-master offline — messages wait'), ('gray', '106k ctx')])
                 + f'<div class="scroll">{CHAT}</div>' + comp() + bnav() + ann(80, 'conversation 809 px · 81 %'))
    focus = phone(topbar('VibeMachine', 'Controller', count='sleeping')
                  + f'<div class="scroll" style="display:flex;flex-direction:column;justify-content:flex-end">{CHAT}</div>'
                  + '<div class="comp open"><div class="ta">Approve, and run the Nightly first|</div><div class="tools">'
                  + f'<span class="ib">{ic("clip", "i i20")}</span><span class="ib">{ic("image", "i i20")}</span><span class="tag">claude-opus-5-5 ▾</span><span style="flex:1"></span><span class="send" style="width:44px;height:44px;border-radius:22px;display:grid;place-items:center;background:var(--ac);color:var(--acTx)">{ic("paper", "i i20")}</span></div></div>'
                  + '<div class="kbd">keyboard (the bottom nav hides while typing)</div>')
    chats = phone(topbar('VibeMachine', 'Controller', count='sleeping') + f'<div class="scroll">{CHAT}</div>' + comp() + bnav()
                  + sheet('Chats', ''.join([opt('Controller', 'sleeping', True, 'bot', 'pinned · 46 min ago'),
                                            opt('Why does the e2e step on the 8 GB board pick 3 workers?', '', icon='msg', sub='claude-sonnet-5-5 · 1 h ago'),
                                            opt('Draft the v0.5.0 release notes from CHANGELOG.md', '', icon='msg', sub='7 h ago'),
                                            opt('Explain the lane order policy stop vs skip', '', icon='msg', sub='yesterday'),
                                            '<div class="lbl">Session</div>', opt('Show: all · messages · tools · problems', '', icon='filter'),
                                            opt('Model and effort…', '', icon='sliders'), opt('Restart session…', '', icon='refresh')]), '+ New chat'))
    run_today = bands([('app top bar', 53, 'chrome'), ('scheduler banner', 55, 'banner'), ('project block (sticky)', 141, 'chrome'), ('', 24, 'gap'),
                       ('run d70g83t5 · pills · Terminal · Stop', 84, 'chrome'), ('facts: node, account, model, tokens, started', 86, 'chrome'),
                       ('red unreachable line', 35, 'chrome'), ('time bar', 18, 'chrome'), ('', 12, 'gap'),
                       ('Transcript · Live · Log · Artifacts · Details', 48, 'chrome'), ('read-only banner', 70, 'chrome'),
                       ('filter chips', 44, 'chrome'), ('', 0, 'gap'), ('transcript ≈ 106 px · 11 %', 0, 'content'),
                       ('composer + 3-line hint', 176, 'chrome'), ('bottom nav', 53, 'nav')])
    run = phone(topbar('run d70g83t5', 'design · VM-1598', count='14 min', needs=0, extra=f'<span class="btn sm danger" style="margin-right:4px">{ic("stop", "i i14")}Stop</span>')
                + strip([('red', 'pi5-master offline'), ('gray', 'read-only: driven by the loop')])
                + '<div style="flex-shrink:0;display:flex;align-items:center;gap:8px;height:36px;padding:0 12px;font-family:var(--mono);font-size:11px;color:var(--tx3);border-bottom:1px solid var(--bd);white-space:nowrap;overflow:hidden"><span class="pill blue">running</span>opus-5-5 high · 14/90 min · 14 in · 67 out · ≈$0.48<span style="margin-left:auto">' + ic('down', 'i i14') + '</span></div>'
                + '<div class="tabs2"><span class="on">Transcript</span><span>Live</span><span>Log</span><span>Artifacts <span class="mono tx3">2</span></span><span class="f">' + ic('filter') + '</span></div>'
                + f'<div class="scroll">{CHAT}</div>' + comp('Note to the running agent') + bnav() + ann(160, 'transcript 731 px · 73 %'))
    body = '<div class="row">' \
        + col('<b>Today</b> · project Controller', today,
              '<div class="today">Project block 141 + chat picker 44 + session bar 53 + red offline line 48 + composer 149: the conversation gets <b>362 px (36 %)</b>; at 412×915 29 %. The global controller (no project block) gets 61 %.</div>') \
        + col('<b>Proposed</b> · Controller', prop,
              '<div class="target">The section title shows the session state ("Controller · sleeping ▾" opens the Chats sheet). Node offline and context size join the strip. The composer is one <b>56 px</b> line until focused. Conversation: <b>809 px, 81 %</b> (today 362 px, 36 %) (scrolling up in the chat also hides the top bar).</div>') \
        + col('<b>Proposed</b> · typing', focus,
              '<div class="target">Focused: the composer grows (attach, image, model) above the keyboard; the hint text is gone on phones (Enter = new line, Send button sends).</div>') \
        + '</div><div class="row" style="margin-top:28px">' \
        + col('Chats sheet (tap the title)', chats, '<ul class="why"><li>Replaces the chat picker row and the session bar\'s select, filter and ⋯.</li></ul>') \
        + col('<b>Today</b> · run page', run_today,
              '<div class="today">The run header, its facts, an unreachable line, a time bar, the tabs, a read-only banner and the filter chips stack to <b>664 px</b>; with the 176 px composer the transcript gets <b>~106 px (11 %)</b>; at 390×844 none.</div>') \
        + col('<b>Proposed</b> · run page', run,
              '<div class="target">Top bar = the run (back to Runs, Stop). Offline + read-only in the strip. Facts fold into one 36 px line (tap to open). Tabs 40 px with the filter as an icon. Transcript: <b>731 px, 73 %</b> (today ~106 px).</div>') \
        + '</div>'
    return page('05 · Controller chat and run page: the conversation gets the screen', 'Project controller of VibeMachine and a live design run at 448×998; the node is offline, as in the seed.', body)


def a06():
    runs = phone(topbar('VibeMachine', 'Runs', count='3 live') + strip(STATUS)
                 + '<div class="scroll"><div class="bar"><div class="seg2"><span class="on">All</span><span>Live <span class="c">3</span></span><span>Failed</span></div><span class="sq">' + ic('filter') + '</span></div><div class="list">'
                 + ''.join(f'<div class="rrow"><div class="a"><span class="tag">{m}</span><span class="mono" style="font-size:12px">run {r}</span><span class="pill {tone}">{st}</span><span class="w">{w}</span></div><div class="t">{t}</div><div class="b">{b}</div></div>'
                           for m, r, tone, st, w, t, b in [
                               ('design', 'd70g83t5', 'blue', 'running', '14 min', 'VM-1598 Phone UX analysis (Pixel 8 Pro)', 'opus-5-5 · pi5-master · 14 in · 67 out · ≈$0.48'),
                               ('research', 'k1g4eeg9', 'blue', 'running', '15 min', 'no task picked yet', 'opus-5-5 · pi5-master · 44 in · 327 out · ≈$1.33'),
                               ('test', '0n5bcqjs', 'blue', 'running', '27 min', 'VM-1581 Remove building VibeMachine images on nodes', 'sonnet-5-5 · pi5-master · 10 in · 54 out · ≈$0.17'),
                               ('controller', '3t0w0jm8', 'gray', 'sleeping', '46 min', 'project controller', 'opus-5-5 · 56 in · 9.1k out · $1.24'),
                               ('research', '5mysnfhb', 'green', 'succeeded', '55 min', 'Workflow v2 review of the current cycle', 'opus-5-5 · 318 in · 90k out · $7.16 · 2 commits'),
                               ('dev', '73vbhaqj', 'green', 'succeeded', '56 min', 'VM-1581 GHCR-only images', 'opus-5-5 · 2.3k in · 142k out · $16.78 · 3 commits'),
                               ('test', 'q2m81zke', 'red', 'failed', '2 h', 'VM-1563 Nightly promote without a green gate', 'sonnet-5-5 · 1.1k in · 61k out · $3.02'),
                               ('merge', 'w8d0c2xa', 'green', 'succeeded', '2 h', 'merge into develop · 4 branches', 'sonnet-5-5 · 210 in · 12k out · $0.41')])
                 + '</div></div>' + bnav())
    mem = phone(topbar('VibeMachine', 'Memory', count='300') + strip(STATUS)
                + '<div class="scroll"><div class="bar"><span class="srch">' + ic('search', 'i i14') + 'Search titles, tags, text</span><span class="sel">Decisions</span><span class="sq">' + ic('more-v') + '</span></div><div class="list" style="gap:4px">'
                + ''.join(f'<div class="rrow" style="padding:8px 12px"><div class="a"><span class="pill {tone}">{k}</span><b style="font-size:13px;overflow:hidden;text-overflow:ellipsis">{t}</b></div><div class="b">{w}</div></div>'
                          for k, tone, t, w in [
                              ('state', 'yellow', 'Project state', 'in every prompt'),
                              ('decision', 'green', 'Versions stay on 0.5.x until the owner says 0.6; releases manual', '2 h ago · owner'),
                              ('decision', 'green', 'Workflow v2 direction (owner 2026-12-11)', '3 h ago · owner'),
                              ('fact', 'blue', 'GitHub Nightly does not run the live GitLab/heavy suites', '5 h ago'),
                              ('decision', 'green', 'Dropped 2026-12-11: Gitea mirrors, node image builds, self-update pipeline', '6 h ago'),
                              ('decision', 'green', 'Images come from GHCR only', '6 h ago'),
                              ('fact', 'blue', 'v0.5.1 released (reinstall release)', 'yesterday'),
                              ('decision', 'green', 'Postgres plan approved as (a): quick wins now, the rest on triggers', '2 days ago'),
                              ('decision', 'green', 'Accounts are used in order, not balanced', '2 days ago'),
                              ('decision', 'green', 'New installs are standalone (native); install.sh --update for both', '2 days ago')])
                + '</div></div>' + bnav())
    lanes = phone(topbar('VibeMachine', 'Board · Lanes', count='1 open') + strip(STATUS)
                  + '<div class="scroll">' + board_toolbar('Lanes') + '<div class="list">'
                  + '<div class="rrow" style="border-left:3px solid var(--teal)"><div class="a"><span class="tag" style="color:var(--teal)">LANE Z</span><b style="font-size:14px;overflow:hidden;text-overflow:ellipsis">AI, registry, notification and MCP</b><span class="w">' + ic('more-v') + '</span></div>'
                  + '<div class="b" style="white-space:normal">idle · 42/43 done · waits: VM-1195 needs VM-1219 (cancelled) <span class="blue">Open VM-1219</span></div></div>'
                  + gh('Ready', 1) + card('VM-1195', 3, 'External secret refs beyond integration credentials (pipelines, MCP env, accounts)', '<span>M21</span><span>feature</span>')
                  + gh('Done', 39, 'Show') + gh('Main stream', 36, '')
                  + todo_cards(5) + '</div></div>' + bnav())
    miles = phone(topbar('VibeMachine', 'Board · Milestones', count='23') + strip(STATUS)
                  + '<div class="scroll">' + board_toolbar('Milestones', '23') + '<div class="list" style="gap:4px">'
                  + ''.join(f'<div class="rrow"{" style=&quot;border-left:3px solid var(--ac)&quot;" if cur else ""}><div class="a"><span class="mono tx3" style="width:34px">{k}</span><b style="font-size:14px;overflow:hidden;text-overflow:ellipsis">{t}</b><span class="w">{d}/{n}</span></div>'
                            f'<div style="height:4px;border-radius:2px;background:var(--s3);margin:7px 0 4px 40px"><div style="height:4px;border-radius:2px;background:var(--green);width:{round(d / n * 100)}%"></div></div><div class="b" style="padding-left:40px">{s}</div></div>'
                            for k, t, d, n, s, cur in [
                                ('M5', 'Controllers and chats', 317, 318, '1 to do · pace 23/day · current', True),
                                ('M27', 'Workflow v2: simpler work cycle', 0, 2, '2 to do · new', False),
                                ('M7', 'Cluster', 153, 154, '1 to do · pace 11/day', False),
                                ('M8', 'Migration and operations', 135, 141, '6 to do · pace 9.6/day', False),
                                ('M10', 'Public release v0.5.0 (GitHub + GHCR)', 88, 90, '2 to do', False),
                                ('M21', 'Integrations', 61, 66, '5 to do · lane Z', False),
                                ('M22', 'Pipelines', 40, 42, '2 to do', False),
                                ('M23', 'Web UI polish', 210, 214, '4 to do', False),
                                ('M24', 'Async data layer', 0, 6, 'backlog · on trigger', False)])
                  + '</div></div>' + bnav())
    dash = phone(topbar('Dashboard', None, needs=0, back=False, extra=f'<span class="ib">{ic("search", "i i20")}</span><span class="ib">{ic("heart", "i i20")}<span class="dot"></span></span>')
                 + strip([('yellow', 'Scheduler off'), ('red', 'no node ready'), ('ac', '14 need you')])
                 + '<div class="scroll"><div class="list" style="padding-top:8px">' + gh('Needs you', 14, 'All 14')
                 + icard('question', 'blue', 'Як округлювати суми до сплати: до копійок чи до гривні?', 'Квартирна бухгалтерія · KB-1', None, '1 min ago', True)
                 + icard('health', 'red', 'The master was unreachable for 12 min', 'global · 11 min ago', None, '11 min ago', True)
                 + gh('Live runs', 7)
                 + ''.join(f'<div class="rrow"><div class="a"><b style="font-size:13px">{p}</b><span class="tag">{m}</span><span class="w">{w}</span></div><div class="t">{t}</div><div class="b red">node offline · last seen 11 min ago</div></div>'
                           for p, m, w, t in [('VibeMachine', 'design', '14 min', 'VM-1598 Phone UX analysis'), ('VibeMachine', 'research', '15 min', 'no task picked yet'), ('VibeMachine', 'test', '27 min', 'VM-1581 Remove building images on nodes'), ('Sync Music', 'dev', '32 min', 'SM-1 Playlist sync: resume after errors')])
                 + '</div></div>' + bnav('dash'))
    body = '<div class="row">' \
        + col('Runs · <b>today 438 px chrome, 6/50</b>', runs, '<div class="target">Segmented All · Live · Failed + Filters (mode, node) in one row; rows 76 px. <b>8 runs</b>, first at ~150 px.</div>') \
        + col('Memory · <b>today 561 px chrome, 7/31</b>', mem, '<div class="target">Search + kind select + ⋮ (Export, New, Superseded, sort) in one row instead of four (the kind chips wrapped to 2 rows). <b>10 entries</b>.</div>') \
        + col('Board › Lanes · <b>today 721 px chrome, 3/14</b>', lanes, '<div class="target">The lane controls (Allow lanes…, max lanes text) go to the lane ⋮ and the View sheet; the lane header is one 64 px card. <b>≥ 5 tasks</b>.</div>') \
        + '</div><div class="row" style="margin-top:28px">' \
        + col('Board › Milestones · <b>today 531 px chrome, 3/20</b>', miles, '<div class="target">One 64 px row per milestone; the current one marked, its acceptance opens in place. <b>9 milestones</b>.</div>') \
        + col('Dashboard · <b>today 72 %</b>', dash, '<div class="target">Already good; it gets the frame: the scheduler banner (55 px) becomes the strip, the "Today at a glance" counts join it.</div>') \
        + '</div>'
    return page('06 · Runs, Memory, Lanes, Milestones, Dashboard', 'The same rules on the other list screens: the frame of 01, one toolbar row, compact rows. 448×998.', body)


def a07():
    loading = phone(topbar('VibeMachine', 'Board', count='…') + '<div class="scroll">' + board_toolbar(count='…') + picker()
                    + '<div class="list">' + gh('In progress', '…') + ''.join(f'<div class="skel" style="height:{h}px"></div>' for h in [66, 78, 66, 78, 66, 78, 66]) + '</div></div>' + bnav())
    empty = phone(topbar('Shop', 'Board', count='0', needs=0) + '<div class="scroll">' + board_toolbar(count='0') + f'<div class="empty">{ic("columns", "i i20")}<b>No tasks yet</b>Ask the controller to plan the first milestone, or add a task yourself.<span class="btn pri">{ic("plus")}Task</span><span class="btn">{ic("bot")}Open the controller</span></div></div>' + bnav(), 'p390')
    nomatch = phone(topbar('VibeMachine', 'Board', count='39') + '<div class="scroll">' + board_toolbar(count='0', filters=3)
                    + '<div class="chips" style="padding-top:0"><span class="chip x">Lane Z</span><span class="chip x">P1</span><span class="chip x">bug</span></div>'
                    + f'<div class="empty"><b>No task matches</b>3 filters are on.<span class="btn">Clear filters</span></div></div>' + bnav(), 'p390')
    error = phone(topbar('VibeMachine', 'Board', count='39') + strip([('yellow', 'Reconnecting to the master…')])
                  + '<div class="scroll">' + board_toolbar() + '<div class="err">' + ic('alert') + '<div><b>The board could not load.</b><br><span class="tx2">network error · 502 from /api/v1/tasks</span></div><span class="btn sm">Retry</span></div></div>' + bnav(), 'p390')
    danger = phone(topbar('Квартирна бухгалтерія — облік комунальних платежів і лічильників', 'Board', count='12', needs=2)
                   + strip([('gray', 'Full access on · 1 h 40 min left')], True).replace('class="sd" style="--c:var(--gray)"', 'class="sd" style="--c:#fff"')
                   + strip([('yellow', 'Draining: no new runs'), ('blue', '1 running')])
                   + '<div class="scroll">' + board_toolbar(count='212') + picker('To do', counts=(1, 0, 12, 199))
                   + '<div class="list">' + gh('To do', 12) + card('KB-1', 1, 'Імпорт показників лічильників з фото (OCR) та перевірка аномалій у споживанні', '<span>M2</span><span>feature</span>')
                   + card('KB-7', 2, 'Звіт за рік: PDF з графіками споживання для ОСББ', '<span>M3</span>') + card('KB-9', 3, 'Тарифи 2027: оновити ціни на газ і воду', '<span>M3</span>') + '</div></div>' + bnav(), 'p390')
    landscape_note = phone(topbar('VibeMachine', 'Board', count='39') + strip(STATUS) + '<div class="scroll">' + board_toolbar() + picker('Done')
                           + '<div class="list">' + gh('Done', '1,416', 'Older…') + ''.join(card(f'VM-15{80 - i}', 2 + (i % 2), t, '<span>M8</span><span class="green">done 2 h ago</span>') for i, t in enumerate([
                               'Audit and remove dead build-on-node code', 'GHCR-only images in the cluster IT', 'Registry card text follows GHCR-only images',
                               'CLI node update test follows GHCR-only images', 'Drop the prebuild scenario from the cluster IT', 'Nightly prunes old pre-releases with their tags',
                               'Release notes from commits and done tasks'])) + '</div></div>' + bnav(), 'p412')
    body = '<div class="row">' \
        + col('Loading (448×998)', loading, '<ul class="why"><li>The frame renders at once; skeleton cards at the compact height, so nothing jumps when data arrives.</li></ul>') \
        + col('Empty project', empty) + col('Filters match nothing', nomatch) \
        + '</div><div class="row" style="margin-top:28px">' \
        + col('Error + reconnecting', error, '<ul class="why"><li>Connection state lives in the strip (no "live" pill when all is well); load errors sit in the content with Retry.</li></ul>') \
        + col('Danger switch + draining, long Cyrillic name', danger, '<ul class="why"><li>A danger switch keeps its own red strip (not folded, not dismissible); other states share the second strip.</li><li>The long name is cut in the bar; the section sheet shows it in full.</li></ul>') \
        + col('Done group opened (412×915)', landscape_note, '<ul class="why"><li>Done shows the last 20 by default, then "Older…" pages; the 1,416 done cards are never all rendered.</li></ul>') \
        + '</div>'
    return page('07 · States', 'Loading, empty, no match, error, reconnecting, danger switch, draining, long and non-Latin text; at 448, 412 and 390 px.', body)


ARTBOARDS = {
    '01-frame.html': a01,
    '02-board.html': a02,
    '03-task-drawer.html': a03,
    '04-inbox.html': a04,
    '05-chat-and-run.html': a05,
    '06-other-screens.html': a06,
    '07-states.html': a07,
}

if __name__ == '__main__':
    for name, fn in ARTBOARDS.items():
        (OUT / name).write_text(fn())
        print('wrote', name)
