"""Writes the VM-1426 artboards: standalone HTML files with kit.css + project.css inlined (no server, no network, no script).
Run from anywhere:  python3 docs/design/proposals/VM-1426/build.py
Every artboard is responsive (the same file is the 1280 px and the 390 px artboard) and follows prefers-color-scheme
(dark by default)."""
from pathlib import Path

OUT = Path(__file__).resolve().parent
CSS = (OUT / 'kit.css').read_text() + '\n' + (OUT / 'project.css').read_text() + '''
html, body { height: auto; min-height: 100%; }
@media (max-width: 767px) { .tabbar { position: static; } }
.top h1 { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
'''

P = {
    'dash': '<rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/>',
    'inbox': '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.5 5.1 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.9A2 2 0 0 0 16.8 4H7.2a2 2 0 0 0-1.7 1.1z"/>',
    'activity': '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
    'folder': '<path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z"/>',
    'bot': '<rect x="3" y="8" width="18" height="12" rx="2"/><path d="M12 8V4H8"/><path d="M9 13v2M15 13v2"/>',
    'server': '<rect x="2" y="3" width="20" height="8" rx="2"/><rect x="2" y="13" width="20" height="8" rx="2"/><path d="M6 7h.01M6 17h.01"/>',
    'plug': '<path d="M12 22v-5M9 8V2M15 8V2M18 8v5a6 6 0 0 1-12 0V8z"/>',
    'pipe': '<circle cx="6" cy="6" r="3"/><circle cx="18" cy="18" r="3"/><path d="M6 9v3a3 3 0 0 0 3 3h6"/>',
    'chart': '<path d="M3 3v18h18"/><path d="M8 17V9M13 17V5M18 17v-6"/>',
    'gear': '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1 7 17M17 7l2.1-2.1"/>',
    'search': '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
    'more': '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
    'more-v': '<circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/>',
    'check': '<path d="M20 6 9 17l-5-5"/>',
    'x': '<path d="M18 6 6 18M6 6l12 12"/>',
    'alert': '<path d="m21.7 18-8-14a2 2 0 0 0-3.4 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3z"/><path d="M12 9v4M12 17h.01"/>',
    'info': '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
    'chev': '<path d="m9 18 6-6-6-6"/>',
    'down': '<path d="m6 9 6 6 6-6"/>',
    'up': '<path d="m18 15-6-6-6 6"/>',
    'arrowr': '<path d="M5 12h14M13 6l6 6-6 6"/>',
    'pause': '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
    'pausec': '<circle cx="12" cy="12" r="10"/><path d="M10 15V9M14 15V9"/>',
    'play': '<path d="m6 3 14 9-14 9z"/>',
    'pencil': '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
    'pin': '<path d="M12 17v5M9 10.8V4h6v6.8l3 3.2v3H6v-3z"/>',
    'plus': '<path d="M12 5v14M5 12h14"/>',
    'filter': '<path d="M22 3H2l8 9.5V19l4 2v-8.5z"/>',
    'clock': '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
    'grip': '<circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/>',
    'msg': '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
    'paper': '<path d="m22 2-7 20-4-9-9-4z"/><path d="M22 2 11 13"/>',
    'clip': '<path d="m21.4 11-8.5 8.5a5.5 5.5 0 0 1-7.8-7.8l8.5-8.5a3.7 3.7 0 0 1 5.2 5.2l-8.5 8.5a1.8 1.8 0 0 1-2.6-2.6L15.5 6.5"/>',
    'zap': '<path d="M13 2 3 14h9l-1 8 10-12h-9z"/>',
    'cal': '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
    'book': '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V2H6.5A2.5 2.5 0 0 0 4 4.5z"/><path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5"/>',
    'git': '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="9" r="3"/><path d="M6 9v6M18 12c0 3-3 4-9 5"/>',
    'box': '<path d="M21 8 12 3 3 8v8l9 5 9-5z"/><path d="m3 8 9 5 9-5M12 13v8"/>',
    'term': '<path d="m4 17 6-6-6-6M12 19h8"/>',
    'globe': '<circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15 15 0 0 1 0 20 15 15 0 0 1 0-20"/>',
    'file': '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
    'graph': '<circle cx="5" cy="6" r="2"/><circle cx="19" cy="6" r="2"/><circle cx="12" cy="18" r="2"/><path d="M7 6h10M6 8l5 8M18 8l-5 8"/>',
    'refresh': '<path d="M21 12a9 9 0 0 1-15 6.7L3 16M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5M3 21v-5h5"/>',
    'loader': '<path d="M21 12a9 9 0 1 1-6.2-8.6"/>',
    'ext': '<path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
    'trash': '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/>',
    'lock': '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    'layers': '<path d="m12 2 10 5-10 5L2 7z"/><path d="m2 17 10 5 10-5M2 12l10 5 10-5"/>',
    'flag': '<path d="M4 22V4a1 1 0 0 1 1-1h12l-2 4 2 4H5"/>',
    'brain': '<path d="M12 5a3 3 0 1 0-5.9.9A4 4 0 0 0 4 13a4 4 0 0 0 4 6h1V5.8M12 5a3 3 0 1 1 5.9.9A4 4 0 0 1 20 13a4 4 0 0 1-4 6h-1"/>',
    'columns': '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18M15 3v18"/>',
}


def ic(name, cls='i'):
    return f'<svg class="{cls}" viewBox="0 0 24 24" aria-hidden="true">{P[name]}</svg>'


def pill(text, tone='gray', mono=False):
    return f'<span class="pill p-{tone}{" mono" if mono else ""}">{text}</span>'


def btn(text='', kind='', icon=None, title=None, sq=False, disabled=False):
    cls = 'btn' + (f' {kind}' if kind else '') + (' sq' if sq else '')
    t = f' title="{title}" aria-label="{title}"' if title else ''
    return f'<button class="{cls}"{" disabled" if disabled else ""}{t}>{ic(icon) if icon else ""}{text}</button>'


def seg(options, on, label='View'):
    b = ''.join(f'<button role="radio" aria-checked="{"true" if o == on else "false"}"{" class=on" if o == on else ""}>{o}</button>' for o in options)
    return f'<div class="seg" role="radiogroup" aria-label="{label}">{b}</div>'


def lane(key, tone='teal'):
    return f'<span class="lkey" style="--c:var(--{tone})">LANE {key}</span>'


# ---------------------------------------------------------------- shell + frame
NAV = [('dash', 'Dashboard', None), ('inbox', 'Inbox', '10'), ('folder', 'Projects', None), ('bot', 'Global controller', None),
       ('server', 'Nodes', None), ('plug', 'Integrations', None), ('pipe', 'Pipelines', None), ('chart', 'Usage', None),
       ('gear', 'Settings', None)]

TABS = [('controller', 'Controller', ''), ('board', 'Board', '<span class="n">39</span>'),
        ('runs', 'Runs', '<span class="n g">4 live</span>'), ('workbench', 'Workbench', ''), ('memory', 'Memory', ''),
        ('automation', 'Automation', ''), ('settings', 'Settings', '')]

NAME = 'VibeMachine'


def frame(title, tab, body, name=NAME, meta='vibe-machine · M5 Controllers and chats · 2 repos', needs=2,
          running=True, banner=True, status=('active', 'green'), tabs=TABS):
    nav = ''.join(f'<a class="{"on" if n == "Projects" else ""}">{ic(i, "i i18")}{n}' + (f'<span class=badge>{b}</span>' if b else '') + '</a>'
                  for i, n, b in NAV)
    proj = lambda n, m, c, b='': f'<div class="proj"><span class="dot" style="background:var(--{c})"></span><span>{n}</span><span class="m">{b}{m}</span></div>'
    side = (f'<aside class="side"><div class="logo"><span class="mark">V</span>VibeMachine</div><nav class="nav">{nav}</nav>'
            f'<h6>Pinned</h6>{proj(name if len(name) < 22 else name[:20] + "…", "design", "green", "<span style=color:var(--ac)>2</span> ")}'
            f'<h6>Recent</h6>{proj("Shop", "dev", "green", "<span style=color:var(--ac)>2</span> ")}{proj("Квартирна бухгалтерія", "idle", "gray")}'
            f'<div class="foot nav"><a>{ic("activity", "i i18")}Activity · Jobs · History</a><a>{ic("info", "i i18")}About <span class="mono tx3 s11">0.5.0</span></a></div></aside>')
    ban = (f'<div class="banner">{ic("pausec")}<span><b>Scheduler is off</b> <span class="tx2">— runs start only manually (Run now).</span></span>'
           f'<span class="sp"></span>{btn("Turn on", "sm")}</div>') if banner else ''
    tabs_html = ''.join(f'<a class="{"on" if k == tab else ""}">{l}{n}</a>' for k, l, n in tabs)
    nd = (f'<a class="needs" title="Open the Inbox filtered to this project">{ic("inbox")}<span class="hide-m">Needs you</span><b>{needs}</b></a>'
          if needs else '')
    r2 = (f'<div class="r2">{ic("clock")}<span>Running: 2 dev · research · design</span><span class="red">· 4 on pi5-master, unreachable 2 min</span>'
          f'<a class="link hide-m" style="margin-left:4px">Runs ›</a></div>') if running else '<div class="r2">' + ic('clock') + '<span>Idle · next run when the scheduler is on</span></div>'
    head = (f'<div class="ph2"><div class="r1"><h2 title="{name}">{name}</h2>'
            f'<span class="hide-m" style="display:flex;gap:2px">{btn("", "ghost sm sq", "pencil", "Rename")}{btn("", "ghost sm sq", "pin", "Unpin")}</span>'
            f'<span class="hide-m">{pill(status[0], status[1])}</span><span class="meta hide-m">{meta}</span>'
            f'<div class="acts">{nd}{btn("<span class=hide-m>Pause</span>", "", "pause", title="Pause")}{btn("Run<span class=hide-m> now</span>", "primary", "play")}'
            f'<span class="hide-d">{btn("", "ghost sq", "more-v", "Rename, pin, copy slug")}</span></div></div>{r2}</div>')
    tb = ''.join(f'<a class="{"on" if t == "Projects" else ""}">{ic(i, "i i18")}{t}</a>'
                 for i, t in [('dash', 'Dashboard'), ('inbox', 'Inbox'), ('folder', 'Projects'), ('server', 'Nodes'), ('more', 'More')])
    return f'''<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>VM-1426 · {title}</title><style>{CSS}</style></head>
<body><div class="app">{side}
<div class="main"><header class="top"><h1>{name}</h1><div class="search">{ic("search")}Search…<kbd>Ctrl K</kbd></div><span class="live">live</span></header>
{ban}{head}<nav class="ptabs2" aria-label="Project">{tabs_html}</nav>
<div class="content pc">{body}</div>
</div></div>
<nav class="tabbar">{tb}</nav>
</body></html>
'''


def page(title, body):
    """A plain sheet (no app shell) for the tab map."""
    return f'''<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>VM-1426 · {title}</title><style>{CSS}
.sheet {{ max-width: 1240px; margin: 0 auto; padding: 24px; }}
.sheet h1 {{ margin: 0 0 4px; font-size: 22px; font-weight: 650; }}
.sheet > p {{ margin: 0 0 16px; color: var(--tx2); max-width: 90ch; }}
@media (max-width: 767px) {{ .sheet {{ padding: 14px 12px; }} .sheet h1 {{ font-size: 18px; }} }}
</style></head><body><div class="sheet">{body}</div></body></html>
'''


def before(text):
    return f'<div class="before">{ic("alert")}<span><b>Today:</b> {text}</span></div>'


# ---------------------------------------------------------------- 01 tab map
OLD = [
    ('Controller', 'keep', 'Controller — plus the manual Chats in its side list'),
    ('Board', 'keep', 'Board (Kanban · List · Lanes · Milestones)'),
    ('Milestones', 'merged', 'Board › Milestones view'),
    ('Lanes', 'merged', 'Board › Lanes view + lane drawer'),
    ('Runs', 'keep', 'Runs'),
    ('Inbox', 'moved', '“Needs you 2” in the header → Inbox ?project='),
    ('Chats', 'merged', 'Controller side list (“Chats”)'),
    ('Workbench', 'keep', 'Workbench (Files · Terminal · Browser · Containers)'),
    ('Containers', 'merged', 'Workbench › Containers'),
    ('Memory', 'keep', 'Memory'),
    ('Repos', 'moved', 'Settings › Repos & Git'),
    ('Pipelines', 'merged', 'Automation › Pipelines'),
    ('Automations', 'merged', 'Automation › Rules (+ Schedules)'),
    ('Runbooks', 'merged', 'Automation › Runbooks'),
    ('Settings', 'keep', 'Settings (+ Repos & Git)'),
]

NEW = [
    ('Controller', 'default', 'The project controller chat, full height. A 248 px side list holds the controller (pinned, first) and the manual Chats with “New chat”; the empty “Pick a chat” pane goes away because the controller is always selected.', ['Controller', 'Chats']),
    ('Board', '39', 'All planning in one place. One toolbar row (view · search · Filters · + Task). The lane strip becomes a filter chip; lane settings open in a drawer from the Lanes view; Milestones is a dense table view with the current milestone first.', ['Kanban', 'List', 'Lanes', 'Milestones']),
    ('Runs', '4 live', 'Unchanged list; the header’s running line links here.', ['All', 'Active', 'Failed', '…']),
    ('Workbench', '', 'The live workspace on a node. Containers join as a fourth view: they are this workspace’s containers, images and volumes, and share the “node unreachable” state.', ['Files', 'Terminal', 'Browser', 'Containers']),
    ('Memory', '', 'Unchanged, with the chip row folded into one Kind select on phones.', ['State', 'Decisions', 'Facts', '…']),
    ('Automation', '', 'Everything that runs by itself or on a button: pipelines, event rules, schedules and runbooks on one page, one row each, sections with counts and empty lines.', ['Pipelines', 'Rules', 'Schedules', 'Runbooks']),
    ('Settings', '', 'Config, now with a “Repos & Git” section (repo cards + commit identity) next to Integrations, MCP, Skills, Prompts, Tools, Registry, Secrets, Permissions, Danger zone.', ['General', 'Repos & Git', 'Integrations', '…']),
]


def a01():
    old = ''.join(f'<div class="o {k if k != "keep" else ""}"><b>{n}</b><span class="to">{ic("arrowr")}<span class="cut">{to}</span></span></div>' for n, k, to in OLD)
    new = ''.join(
        f'<div class="n"><div class="t"><span class="idx">{i + 1}</span>{n}<span class="r">{pill(b, "tx2", True) if b else ""}</span></div><p>{d}</p>'
        f'<div class="subs">{"".join(f"<span class=tag>{s}</span>" for s in subs)}</div></div>'
        for i, (n, b, d, subs) in enumerate(NEW))
    legend = ('<div class="legend"><span><i style="background:var(--tx)"></i>stays a tab</span><span><i style="background:var(--blue)"></i>merged into another tab</span>'
              '<span><i style="background:var(--yellow)"></i>moved (header / Settings)</span></div>')
    metrics = [
        ('Primary tabs (+ More)', '10 + 5', '7 + 0'),
        ('Project header + tabs, 390 px (from the banner)', '~270 px', '~125 px'),
        ('Board: first task card from page top, 1280 px', '468 px', '~395 px'),
        ('Board: first task card from page top, 390 px', '700 px', '~390 px'),
        ('Lanes (3 lanes, 95 tasks), page height 1280', '3,928 px', '~1,150 px'),
        ('Milestones (19), page height 1280', '4,102 px', '~1,050 px'),
        ('Milestones (19), page height 390', '5,256 px', '~1,500 px'),
    ]
    rows = ''.join(f'<tr><td>{a}</td><td class="num">{b}</td><td class="num good">{c}</td></tr>' for a, b, c in metrics)
    body = (f'<h1>Project page — target tab structure</h1><p>Today 15 tabs (10 in the row, 5 behind “More”). Proposed: <b>7 tabs, no “More”</b>. '
            f'Every function keeps a home; old URLs redirect (<span class="mono s12">/projects/:slug/lanes → board?view=lanes</span>, '
            f'<span class="mono s12">…/inbox → /inbox?project=:slug</span>, <span class="mono s12">…/repos → settings/repos</span>, '
            f'<span class="mono s12">…/pipelines|automations|runbooks → automation#…</span>, <span class="mono s12">…/chats/:id → controller?chat=:id</span>).</p>'
            f'{legend}<div class="map"><div><h3>Today · 15</h3><div class="old">{old}</div></div><div><h3>Proposed · 7</h3><div class="new">{new}</div></div></div>'
            f'<div class="cmp"><div class="card"><h4>Measured today vs drawn</h4><table><tr><td class="tx3">What</td><td class="num tx3">today</td><td class="num tx3">proposed</td></tr>{rows}</table></div>'
            f'<div class="card"><h4>Rules behind the cut</h4><ul style="margin:0;padding-left:18px;line-height:1.6">'
            f'<li>A tab is a <b>place the owner works daily</b>; setup that changes a few times a month goes to Settings.</li>'
            f'<li><b>One home per object</b>: lanes were edited on two pages and shown on a third; the project inbox repeated the global one with a filter.</li>'
            f'<li>Things that <b>run by themselves</b> (pipelines, rules, schedules, runbooks) are one area — they were four tabs with 1–2 rows each.</li>'
            f'<li>Workshop projects keep their own tab set (VM-712) with the same merges: Chat · Files · Terminal · Runbooks · Memory · Settings, the rest under More.</li>'
            f'</ul></div></div>')
    return page('Tab map', body)


# ---------------------------------------------------------------- 02 board kanban
def tcard(key, prio, title, meta, lanek=None, tone='teal', pills='', attn=False):
    p = f'<span class="prio{" p2" if prio != "P1" else ""}">{prio}</span>'
    return (f'<div class="tc{" attn" if attn else ""}"><div class="k">{key}{p}{lane(lanek, tone) if lanek else ""}<span class="sp"></span>{ic("more-v")}</div>'
            f'<div class="t">{title}</div><div class="m">{pills}{meta}</div></div>')


def board_toolbar(view, count='1302 tasks', extra_filters=True):
    ms = view == 'Milestones'
    tb = (f'<div class="tbar">{seg(["Kanban", "List", "Lanes", "Milestones"], view)}'
          f'<div class="search">{ic("search")}{"Search milestones" if ms else "Search key, title, text"}</div>'
          + ('' if ms else f'{btn("<span class=hide-m>Filters </span><span class=n>2</span>", "", "filter", title="Filters")}<span class="cnt hide-m">{count}</span>')
          + f'<span class="sp"></span>{btn("<span class=hide-m>Milestone</span>" if ms else "<span class=hide-m>Task</span>", "primary", "plus", title="New milestone" if ms else "New task")}</div>')
    fl = ''
    if extra_filters:
        fl = (f'<div class="fline hide-m"><span class="fchip">Lanes: 3 open {ic("down")}</span><span class="fchip">Milestone: M5 {ic("x")}</span>'
              f'<span class="fchip">Hide done older than 7 d {ic("x")}</span><a class="link s12">Clear</a>'
              f'<span class="sp"></span><span>lanes off (owner-set) · merges serialized</span></div>')
    return tb + fl


def a02():
    todo = (tcard('VM-1410', 'P1', 'Inbox: picking a project drops the type filter (VM-929 e2e fails in the GitHub Nightly gate)', 'M21 · dev · bug')
            + tcard('VM-1412', 'P1', 'CI failed: Nightly gate on develop (workspace)', 'bug · #ci')
            + tcard('VM-1414', 'P1', 'Give the owner files from the chat: vibem chat file &lt;path&gt; posts a download card', 'M5 · dev', 'AG', 'blue')
            + tcard('VM-1399', 'P1', 'Clean-machine check against the real GHCR images and on arm64', 'M10 · test')
            + '<div class="more">+ 28 more · 15 ready</div>')
    prog = (tcard('VM-62', 'P1', 'Deploy dev and prod from GHCR images (pull by tag, rollback)', 'owner check · M10', 'AE', 'blue', pill('waiting', 'tx2'))
            + tcard('VM-1335', 'P1', 'Release process: CHANGELOG, GitHub Release workflow and version 0.5.0', 'owner check · M10', 'AE', 'blue', pill('waiting', 'tx2'))
            + tcard('VM-1417', 'P1', 'Chat widgets: the composer text goes with a widget answer as the owner’s note', 'dev run · M5', 'AG', 'blue')
            + '<div class="more">+ 2 more</div>')
    rev = (tcard('VM-1413', 'P1', 'Controller can list and cancel its follow-ups: vibem chat follow-up ls|rm', '<span style="color:var(--red)">node offline · dev run</span>', attn=True)
           + tcard('VM-1416', 'P1', 'Controller chat queue: several queued messages go as one', '<span style="color:var(--red)">node offline · dev run</span>', 'AG', 'blue', attn=True))
    done = (tcard('VM-1404', 'P2', 'After the GHCR answer: re-check anonymous pull, then reopen VM-1336', '#followup')
            + tcard('VM-1397', 'P3', 'Nodes leak an empty anonymous Docker volume on every master reconnect', 'M10 · bug')
            + '<div class="more">Done in the last 7 days · 41 of 1263 · show all</div>')
    col = lambda name, n, c, inner, hide=False: (f'<section class="col{" m-hide" if hide else ""}"><header><span class="dot" style="--c:var(--{c})"></span>{name}<span class="n">{n}</span>'
                                                  f'<span class="sp"></span>{btn("", "ghost sm sq", "more-v", "Column menu")}</header><div class="list">{inner}</div></section>')
    phone_cols = f'<div class="hide-d" style="margin-bottom:8px">{seg(["To do 32", "In progress 5", "Review 2", "Done"], "To do 32", "Column")}</div>'
    body = (before('lane strip, view switch, search, five filter selects and two toggles take <b>~180 px</b> above the first card (1280); on a phone the first card starts at <b>700 px</b>, '
                   'behind a 380 px project header. Done shows 1,263 cards.')
            + board_toolbar('Kanban') + phone_cols
            + f'<div class="kan">{col("To do", "32", "gray", todo)}{col("In progress", "5", "blue", prog, True)}{col("Review", "2", "yellow", rev, True)}{col("Done", "1263", "green", done, True)}</div>')
    return frame('Board · Kanban', 'board', body)


# ---------------------------------------------------------------- 03 board lanes
def orow(n, key, title, st, tone, nxt=False):
    return (f'<div class="orow{" next" if nxt else ""}"><span class="grip">{ic("grip")}</span><span class="num">{n}.</span><span class="key">{key}</span>'
            f'<span class="cut">{title}</span>{pill(st, tone)}<span class="x">{btn("", "ghost sm sq", "x", "Remove from lane")}</span></div>')


def swim(key, tone, name, state, done, total, why, cols=None, order=None, policy=''):
    pct = int(done * 100 / total) if total else 0
    head = (f'<header style="--c:var(--{tone})">{lane(key, tone)}<h3>{name}</h3>'
            f'<span class="facts">{pill(state, "tx2")}<span class="bar"><i style="width:{pct}%"></i></span><span class="mono">{done}/{total}</span>{policy}</span>'
            f'<span class="sp"></span>{btn("Settings", "sm", "gear")}{btn("", "ghost sm sq", "more-v", "Lane menu: run in this order, close lane")}</header>')
    w = f'<div class="why">{ic("alert")}{why}</div>' if why else ''
    inner = ''
    if cols:
        inner = '<div class="slanes">' + ''.join(
            f'<div class="{"" if c else "e"}"><div class="h">{h}<span class="n">{len(c)}</span></div>{"".join(c) if c else "<span class=s12 style=color:var(--tx3)>—</span>"}</div>' for h, c in cols) + '</div>'
    if order:
        inner = '<div class="olist">' + ''.join(order) + '</div>'
    return f'<section class="swim">{head}{w}{inner}</section>'


def small(key, title, st=''):
    return f'<div class="tc"><div class="k">{key}<span class="sp"></span>{st}</div><div class="t">{title}</div></div>'


def a03():
    z = swim('Z', 'teal', 'AI, registry, notification and MCP integrations', 'idle', 42, 43,
             'No actionable dev task: VM-1195 waits for VM-1219 (backlog). <a class="link">Open VM-1219</a>',
             cols=[('ready', [small('VM-1195', 'External secret refs beyond integration credentials', '<span class="prio p2">P3</span>')]), ('in progress', []), ('review', []),
                   ('done', [small('VM-1316', 'OpenRouter: Claude Code harness for anthropic/* models'), small('VM-1315', 'OpenRouter end to end: a dev task runs on an openrouter integration'),
                             '<div class="more">+ 38 more</div>'])])
    ag = swim('AG', 'blue', 'Controller chat UX', 'open', 0, 4, '', policy='<span class="tag">ordered · skip held · no merge wait</span>',
              order=[orow(1, 'VM-1416', 'Controller chat queue: several queued messages go as one', 'review', 'yellow'),
                     orow(2, 'VM-1417', 'Chat widgets: the composer text goes with a widget answer', 'in progress', 'blue', True),
                     orow(3, 'VM-1415', 'Controller chat: stop the reply in progress and edit the last sent message', 'ready', 'tx2'),
                     orow(4, 'VM-1414', 'Give the owner files from the chat: vibem chat file &lt;path&gt;', 'ready', 'tx2')]
              + [f'<div class="orow" style="grid-template-columns:1fr"><span class="s12 tx3">{ic("plus")} Add a task… (key or title)</span></div>'])
    ae = swim('AE', 'blue', 'Release v0.5.0', 'idle', 13, 15, 'No ready dev task (open: 2 waiting for the owner’s check).',
              cols=[('ready', []), ('in progress', [small('VM-62', 'Deploy dev and prod from GHCR images', pill('waiting', 'tx2')), small('VM-1335', 'Release process: CHANGELOG, GitHub Release', pill('waiting', 'tx2'))]),
                    ('review', []), ('done', [small('VM-1388', 'Pipelines for the nightly flow: nightly-promote'), '<div class="more">+ 12 more</div>'])])
    top = (f'<div class="fline" style="margin-top:-2px"><span class="pill mono p-tx2">3 open · lanes off (owner-set)</span><span>max lanes 5 · merges serialized · test sessions run exclusively</span>'
           f'<span class="sp"></span>{btn("Lane", "", "plus")}{btn("Change max lanes…", "ghost")}</div>')
    body = (before('lanes live on three pages: a strip on the Board, the Board’s Lanes view and the Lanes tab, where every lane is an always-open form '
                   '(name, model, node, owned paths, Save) above its full task list — <b>3,928 px</b> for three lanes at 1280, <b>5,950 px</b> on a phone.')
            + board_toolbar('Lanes', extra_filters=False) + top + z + ag + ae
            + f'<div class="closedline">{ic("down")}<span>Closed lanes · 9</span><span class="tx3">W, X, Y, AA, AB, AC, AD, AF … newest first</span></div>')
    return frame('Board · Lanes', 'board', body)


# ---------------------------------------------------------------- 04 lane drawer
def a04():
    under = a03_body_short()
    dr = (f'<aside class="drawer" aria-label="Lane settings"><header>{lane("Z")}<h2>AI, registry, notification and MCP integrations</h2><span class="sp"></span>{btn("", "ghost sq", "x", "Close")}</header>'
          f'<div class="sec"><h4>Lane</h4><label>Name</label><div class="field">AI, registry, notification and MCP integrations</div>'
          f'<div class="two"><div><label>Preferred model</label><div class="select" style="width:100%">project default</div></div>'
          f'<div><label>Preferred node</label><div class="select" style="width:100%">any node</div></div></div></div>'
          f'<div class="sec"><h4>Owned paths <span class="r tx3 s12">one glob per line · disjoint from other lanes</span></h4>'
          f'<div class="ta">packages/master/src/integrations/ai*\npackages/master/src/integrations/registry*\npackages/master/src/integrations/notif*\npackages/master/src/mcp/**\npackages/master/src/secrets/**\npackages/web/src/pages/integrations/**</div>'
          f'<div class="s12 tx3" style="margin-top:6px">8 globs · no overlap with AE, AG</div></div>'
          f'<div class="sec"><h4>Order</h4>{seg(["Unordered", "Ordered"], "Unordered", "Order")}'
          f'<div class="s12 tx3" style="margin-top:6px">Ordered: runs take the first unfinished task; set what happens when it is held and whether to wait for its merge.</div></div>'
          f'<div class="sec"><h4>Why it is independent</h4><div class="s12 tx2" style="line-height:1.5">Owner plan 2026-12-07: AI/registry/notification/MCP adapters and the integrations UI; disjoint from git adapters and pipelines (VM-837 stays in the main stream: it depends on VM-831 in W and VM-834 here).</div></div>'
          f'<footer>{btn("Save", "primary")}{btn("Cancel", "ghost")}<span class="sp"></span>{btn("Close lane…", "danger")}</footer></aside>')
    body = (f'<div class="drawer-wrap"><div class="dim-under hide-m">{under}</div>{dr}</div>')
    return frame('Board · Lanes · lane settings drawer', 'board', body)


def a03_body_short():
    z = swim('Z', 'teal', 'AI, registry, notification and MCP integrations', 'idle', 42, 43, 'No actionable dev task: VM-1195 waits for VM-1219 (backlog).',
             cols=[('ready', [small('VM-1195', 'External secret refs beyond integration credentials')]), ('in progress', []), ('review', []), ('done', ['<div class="more">40 done</div>'])])
    ae = swim('AE', 'blue', 'Release v0.5.0', 'idle', 13, 15, '', cols=[('ready', []), ('in progress', [small('VM-62', 'Deploy dev and prod from GHCR images')]), ('review', []), ('done', ['<div class="more">13 done</div>'])])
    return board_toolbar('Lanes', extra_filters=False) + z + ae


# ---------------------------------------------------------------- 05 milestones
def mrow(key, name, sub, done, total, segs, eta, st, cls=''):
    pct = int(done * 100 / total)
    stack = ''.join(f'<i style="width:{w}%;background:var(--{c})"></i>' for w, c in segs) if segs else f'<i style="width:{pct}%;background:var(--green)"></i>'
    return (f'<div class="mrow {cls}"><span class="key">{key}</span><span class="nm"><b>{name}</b><small>{sub}</small></span>'
            f'<span class="prog"><span class="stack3">{stack}</span><span class="mono">{done}/{total}</span></span>'
            f'<span class="eta">{eta}</span><span class="st">{st}</span>{btn("", "ghost sm sq", "chev", "Open milestone")}</div>')


def a05():
    hd = '<div class="mhead"><span>Key</span><span>Milestone</span><span>Progress</span><span>Done by</span><span>Status</span><span></span></div>'
    cur = mrow('M5', 'Controllers and chats', '2 review · 1 in progress · 10 to do · pace 21/day', 300, 313, [(93, 'green'), (1, 'yellow'), (1, 'blue')], '≈ Dec 10', pill('current', 'ac'), 'cur')
    exp = (f'<div style="padding:4px 12px 12px 68px;border-bottom:1px solid var(--bd);background:color-mix(in srgb, var(--ac) 6%, transparent);font-size:12px;color:var(--tx2);line-height:1.5">'
           f'<b class="tx">Acceptance:</b> owner creates a project from the global controller by description; project controller plans milestones/tasks via vibem; manual chat and takeover/release work; controller refresh keeps working state.'
           f'<div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">{btn("Tasks · 13 open", "sm")}{btn("Details", "sm")}{btn("Check acceptance…", "sm")}</div></div>')
    work = [
        ('M7', 'Cluster', '1 to do · pace 11/day', 153, 154, '≈ Dec 10'),
        ('M12', 'Quality and flaky tests', '1 in progress · 1 to do', 107, 109, '≈ Dec 10'),
        ('M13', 'Integrations core and settings restructure', '1 to do', 32, 33, '≈ Dec 10'),
        ('M11', 'Run modes: research, design, parallel test', '2 to do', 52, 54, '≈ Dec 10–11'),
        ('M21', 'Inbox usability', '1 to do', 22, 23, '≈ Dec 10–11'),
        ('M14', 'AI provider integrations', '1 to do', 20, 21, '≈ Dec 10–11'),
        ('M23', 'Project pages usability', '1 to do', 16, 17, '≈ Dec 10–11'),
        ('M9', 'Later', '2 to do', 26, 28, '≈ Dec 11'),
        ('M10', 'Public release v0.5.0 (GitHub + GHCR)', '1 in progress · 6 to do', 73, 80, '≈ Dec 11–12'),
        ('M16', 'Container registry integrations', '1 to do', 8, 9, '≈ Dec 11–13'),
        ('M15', 'Git integrations', '3 to do', 18, 21, '≈ Dec 12–14'),
        ('M20', 'Secret manager integration', '2 to do', 7, 9, '≈ Dec 13–17'),
    ]
    rows = ''.join(mrow(k, n, s, d, t, None, e, pill('open', 'tx2')) for k, n, s, d, t, e in work)
    fin = ''.join(mrow(k, n, 'nothing left · acceptance not checked', t, t, None, '—', btn('Check…', 'sm'))
                  for k, n, t in [('M8', 'Migration and operations', 128), ('M17', 'Notification integrations', 11), ('M18', 'Tracker integrations and issue intake', 10)])
    tools = (f'<div class="fline"><span>Sort</span>{seg(["Plan order", "Progress", "Due"], "Plan order", "Sort")}<span class="sp"></span>'
             f'{btn("Dependency graph", "ghost", "graph")}</div>')
    body = (before('19 milestones as 180–200 px cards (<b>4,102 px</b> at 1280, <b>5,256 px</b> on a phone); the default sort “Progress ↓” puts five finished milestones on top, the current M5 sits tenth; '
                   'every card repeats its full acceptance text and two links.')
            + board_toolbar('Milestones', extra_filters=False) + tools
            + f'<div class="card" style="overflow:hidden">{hd}'
            + f'<div class="grp">{ic("flag")}Current<span class="n">1</span></div>{cur}{exp}'
            + f'<div class="grp">{ic("layers")}Open, work left<span class="n">12</span><span class="r tx3">plan order · drag to reorder</span></div>{rows}'
            + f'<div class="grp">{ic("check")}Nothing left — check acceptance<span class="n">5</span><span class="r"><a class="link">show 2 more</a></span></div>{fin}'
            + f'<div class="grp">{ic("down")}Done<span class="n">1</span><span class="r tx3">collapsed</span></div></div>')
    return frame('Board · Milestones', 'board', body)


# ---------------------------------------------------------------- 06 controller + chats
def a06():
    items = (f'<div class="citem on"><div class="t">{ic("bot")}<span class="cut">Controller</span>{pill("sleeping", "tx2")}</div><div class="m">context 936k / 150k · $0.0017</div></div>'
             f'<div class="hd">Chats<span class="sp"></span>{btn("New", "sm", "plus")}</div>'
             f'<div class="citem"><div class="t">{ic("msg")}<span class="cut">Explain the lane order policy settings</span></div><div class="m">claude · sonnet-5-5 · stopped · 1 min</div></div>'
             f'<div class="citem"><div class="t">{ic("msg")}<span class="cut">Draft the v0.5.0 release notes</span></div><div class="m">claude · sonnet-5-5 · stopped · 1 min</div></div>'
             f'<div class="citem"><div class="t">{ic("msg")}<span class="cut">Why does the e2e step on the nightly gate time out?</span></div><div class="m">claude · sonnet-5-5 · stopped · 2 h</div></div>'
             f'<div class="citem"><div class="t">{ic("msg")}<span class="cut">Перевір переклад інтерфейсу для українських користувачів</span></div><div class="m">codex · gpt-5.5 · running · now</div></div>')
    pane = (f'<div class="cpane"><div class="bar2">{pill("sleeping", "tx2")}{pill("node offline", "red")}<span class="mono s12" style="color:var(--yellow)">context 936k / 150k</span>'
            f'<span class="sp"></span><span class="hide-m">{seg(["All 5", "Messages 2", "Tools 1", "Problems 0"], "All 5", "Filter")}</span><span class="select hide-d">All 5</span>{btn("", "ghost sq", "more-v", "Chat menu")}</div>'
            f'<div class="notice" style="margin:8px 12px 0">{ic("info")}<span>Context past the refresh threshold (150k). Your next message refreshes it first.</span><span class="acts">{btn("Fresh context now", "sm")}</span></div>'
            f'<div class="msgs"><div class="msg me">Plan the next lane for the project pages rework once VM-1426 is approved.</div>'
            f'<div class="tool">{ic("check")}<b>Read</b> docs/design/proposals/VM-1426/README.md<span class="sp"></span><span class="tx3">ok · 212 lines</span></div>'
            f'<div class="msg">The proposal waits for your answer in the inbox. Once you pick the structure I will file the eight implementation tasks in one lane, Board views first, then the moves, then redirects.</div></div>'
            f'<div class="composer"><span>Message the controller</span><span class="sp"></span><span class="tag">claude-opus-5-5 · medium</span>{btn("", "primary sq", "paper", "Send")}</div></div>')
    body = (before('Controller and Chats are two tabs with two chat UIs; the Chats tab opens on an empty “Pick a chat” pane (900 px of nothing at 1280).')
            + f'<div class="chatwrap"><div class="clist hide-m">{items}</div>'
            + f'<div class="cswitch hide-d"><span class="select" style="flex:1">{ic("bot")}<b>Controller</b><span class="tx3 s12">· 4 chats</span></span>{btn("", "", "plus", "New chat", sq=True)}</div>{pane}</div>')
    return frame('Controller + Chats', 'controller', body)


# ---------------------------------------------------------------- 07 automation
def arow(icon, name, sub, trig, last, acts, on=None):
    sw = f'<span class="sw{"" if on else " off"}"></span>' if on is not None else ''
    return (f'<div class="arow">{ic(icon)}<span class="nm"><b>{name}</b><small>{sub}</small></span><span class="trig">{trig}</span>'
            f'<span class="last">{last}</span><span class="acts">{sw}{acts}</span></div>')


def a07():
    menu = btn('', 'ghost sm sq', 'more-v', 'Edit, duplicate, delete')
    sec = lambda title, n, acts, rows: (f'<section class="asec"><header><h3>{title}</h3><span class="n">{n}</span><span class="acts">{acts}</span></header>'
                                        f'<div class="card">{rows}</div></section>')
    pipes = arow('pipe', 'release', 'Merge develop into main and tag v0.5.0 once CI of develop is green', 'manual · 3 steps · approval', 'never run', btn('Run…', 'sm', 'play') + menu)
    rules = (arow('zap', 'Test after a dev session', 'start a test run', 'run.ended · mode = dev · succeeded', 'not triggered', menu, True)
             + arow('zap', 'Failed merge run → inbox', 'ask “Merge run {{run_id}} failed”', 'run.ended · mode = merge · failed, lost', 'not triggered', menu, True))
    sched = f'<div class="emptyline">No schedules yet. <b>Every night at 3, start a test run</b> · <b>every Monday, create a task</b>. {btn("Schedule", "sm", "plus")}</div>'
    books = (arow('book', 'Prune e2e screenshots older than 7 days', 'Remove /var/tmp/VibeMachine-shots/e2e/* older than 7 days', 'on demand', 'never', btn('Run', 'sm', 'play') + menu)
             + arow('book', 'Re-record the Gitea contract fixtures', 'Run the gitea contract with VIBEM_FIXTURES_RECORD=1 and commit', 'on demand', 'never', btn('Run', 'sm', 'play') + menu))
    log = f'<div class="fline" style="margin-top:14px">{ic("activity")}<span>Execution log: 0 today</span><a class="link">all in Activity →</a></div>'
    nav = f'<div class="fline hide-m">{seg(["All", "Pipelines 1", "Rules 2", "Schedules 0", "Runbooks 2"], "All", "Section")}</div>'
    body = (before('four tabs behind “More” — Pipelines (1 row), Automations (2 rules + Schedules below the fold), Runbooks (2 cards) — each a page with one or two items; schedules are hidden inside Automations.')
            + nav + sec('Pipelines', '1', btn('Pipeline', '', 'plus'), pipes) + sec('Rules', '2 · this project', btn('From template', 'ghost') + btn('Rule', '', 'plus'), rules)
            + sec('Schedules', '0 · times in UTC', '', sched) + sec('Runbooks', '2', btn('Runbook', '', 'plus'), books) + log)
    return frame('Automation', 'automation', body)


# ---------------------------------------------------------------- 08 settings repos
def a08():
    sub = ['General', 'Repos & Git', 'Integrations', 'MCP', 'Skills', 'Prompts', 'Tools', 'Registry', 'Secrets', 'Permissions', 'Danger zone']
    nav = ''.join(f'<a class="{"on" if s == "Repos & Git" else ""}">{s}{" <span class=n>new</span>" if s == "Repos & Git" else ""}</a>' for s in sub)
    repo = lambda n, role, tone, url, path, x: (
        f'<div class="arow" style="grid-template-columns:28px minmax(0,1fr) 180px 120px auto">{ic("git")}<span class="nm"><b>{n} {pill(role, tone)}</b><small class="mono url">{url}</small></span>'
        f'<span class="trig">develop → develop · path {path}</span><span class="last">direct · no mirrors</span><span class="acts">{btn("Edit", "sm", "pencil")}{x}</span></div>')
    repos = (repo('workspace', 'workspace', 'ac', 'https://github.com/vibemachine-hq/vibemachine.git', '.', '')
             + repo('internal', 'code', 'blue', 'https://github.com/vibemachine-hq/vibemachine-internal.git', 'internal', btn('', 'ghost sm sq', 'trash', 'Remove repo')))
    body = (before('Repos is a tab behind “More” with two 500 px cards; the commit identity sits in Settings › Git; both edit the same git setup.')
            + f'<div class="settings"><nav class="subnav">{nav}</nav><div class="stack">'
            + f'<div class="card"><div class="ch"><h2>Repositories</h2><span class="r">{btn("Add repo", "", "plus")}</span></div>'
            + f'<div class="cdesc" style="padding:8px 16px;font-size:12px;color:var(--tx2);border-bottom:1px solid var(--bd)">Runs clone these into the session workspace. Provider <b>Built-in git server</b> · reachable · machine account <span class="mono">vibem-vibe-machine</span> (not created yet) · <a class="link">Integrations › Git</a></div>'
            + repos + '</div>'
            + f'<div class="card"><div class="ch"><h2>Commit identity</h2><span class="r">{pill("owner-only", "tx2")}</span></div>'
            + '<div class="cb idgrid" style="padding:10px 16px;display:grid;grid-template-columns:160px minmax(0,1fr);gap:8px 12px;align-items:center;font-size:13px">'
            + '<span class="tx2">Author name</span><span class="field mono">VibeMachine agent</span><span class="tx2">Author e-mail</span><span class="field mono">agent@vibemachine.invalid</span></div></div>'
            + '</div></div>')
    return frame('Settings · Repos & Git', 'settings', body)


# ---------------------------------------------------------------- 09 states
def a09():
    sk = lambda w: f'<span class="sk" style="width:{w};margin:6px 0"></span>'
    loading = f'<div class="kan" style="grid-template-columns:1fr 1fr">' + ''.join(f'<section class="col"><header>{sk("80px")}</header><div class="list">{"".join(f"<div class=tc>{sk(w)}{sk(v)}</div>" for w, v in [("40%", "90%"), ("35%", "70%")])}</div></section>' for _ in range(2)) + '</div>'
    empty_board = (f'<div class="empty2"><h3>No tasks yet</h3>Tasks appear here when you or the controller add them. The controller can plan milestones and tasks from a description.'
                   f'<div class="acts">{btn("Ask the controller to plan", "primary", "bot")}{btn("Task", "", "plus")}</div></div>')
    empty_lanes = (f'<div class="empty2"><h3>No lanes</h3>Lanes let several dev runs work in parallel on disjoint paths. Max lanes is 0 for this project.'
                   f'<div class="acts">{btn("Allow lanes…")}{btn("Lane", "", "plus", disabled=True)}</div></div>')
    empty_ms = f'<div class="empty2"><h3>No milestones</h3>Group tasks into milestones with an acceptance line to see progress and pace.<div class="acts">{btn("Milestone", "", "plus")}</div></div>'
    err = (f'<div class="notice red" style="margin:0">{ic("alert")}<span><b>Could not load the board.</b> 502 from <span class="mono s12">/api/v1/projects/vibe-machine/tasks</span></span>'
           f'<span class="acts">{btn("Retry", "", "refresh")}</span></div>')
    toast = (f'<div class="toast">{ic("info")}<span><b>Lanes moved to Board › Lanes.</b> <span class="tx2">Lane settings open from each lane’s Settings button.</span></span>'
             f'<span class="sp"></span>{btn("", "ghost sm sq", "x", "Dismiss")}</div>')
    wb = (f'<div class="tbar">{seg(["Files", "Terminal", "Browser", "Containers"], "Containers", "Workbench")}<span class="sp"></span>{btn("Clean up…", "ghost")}</div>'
          f'<div class="empty2"><h3>Containers unknown</h3><a class="link">pi5-master</a> is unreachable (last seen 2 min ago) — its containers show here once it reports again.</div>')
    long_head = (f'<div class="card" style="padding:10px 12px"><div class="ph2" style="padding:0"><div class="r1"><h2 title="Квартирна бухгалтерія та облік комунальних платежів">Квартирна бухгалтерія та облік комунальних платежів за кожен місяць</h2>'
                 f'{pill("paused", "yellow")}<div class="acts"><a class="needs">{ic("inbox")}<b>3</b></a>{btn("", "", "play", "Resume")}{btn("Run now", "primary", "play")}</div></div>'
                 f'<div class="r2">{ic("clock")}<span>Paused by you 2 h ago · 0 running</span></div></div></div>')
    more_menu = (f'<div class="menu"><a>{ic("pencil")}Rename</a><a>{ic("pin")}Unpin</a><a>{ic("clip")}Copy slug <span class="mono tx3 s11" style="margin-left:auto">vibe-machine</span></a>'
                 f'<hr><small>Phone only: the header’s ⋮</small></div>')
    left = (f'<div class="capt">Loading <span class="d">board skeleton, header stays</span></div>{loading}'
            f'<div class="capt">Error</div>{err}'
            f'<div class="capt">Moved tab (first visit of an old URL)</div>{toast}'
            f'<div class="capt">Workbench › Containers, node unreachable</div>{wb}')
    right = (f'<div class="capt">Empty · Board</div>{empty_board}<div class="capt">Empty · Lanes view</div>{empty_lanes}'
             f'<div class="capt">Empty · Milestones view</div>{empty_ms}'
             f'<div class="capt">Long, non-Latin name · paused · idle</div>{long_head}'
             f'<div class="capt">Header menu (phone)</div>{more_menu}')
    body = f'<div class="states"><div>{left}</div><div>{right}</div></div>'
    return frame('States', 'board', body, needs=2)


ARTBOARDS = {
    '01-tab-map.html': a01, '02-board-kanban.html': a02, '03-board-lanes.html': a03, '04-lane-drawer.html': a04,
    '05-board-milestones.html': a05, '06-controller-chats.html': a06, '07-automation.html': a07,
    '08-settings-repos.html': a08, '09-states.html': a09,
}

if __name__ == '__main__':
    for name, fn in ARTBOARDS.items():
        (OUT / name).write_text(fn())
    print(f'wrote {len(ARTBOARDS)} artboards to {OUT}')
