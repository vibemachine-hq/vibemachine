"""Writes the VM-877 artboards: standalone HTML files with kit.css + tools.css inlined (no server, no network).
Run from anywhere:  python3 docs/design/proposals/VM-877/build.py
Every artboard is responsive: the same file is the 1280 px and the 390 px artboard (screenshots of both)."""
from pathlib import Path

OUT = Path(__file__).resolve().parent
CSS = (OUT / 'kit.css').read_text() + '\n' + (OUT / 'tools.css').read_text() + '''
.btn.acc { background: transparent; border-color: var(--ac); color: var(--ac); font-weight: 600; }
.more { display: block; padding: 7px 16px; border-bottom: 1px solid var(--bd); font-size: 12px; color: var(--blue); }
@media (max-width: 767px) { .more { padding: 10px 12px; } .sechead .hint { display: none; } }
/* artboards are full-page screenshots: the save bar (sticky at the bottom in the app) and the phone tab bar
   (fixed at the bottom in the app) are drawn at the end of the page instead */
.savebar { position: static; }
@media (max-width: 767px) { .banner > span:not(.acts) { flex: 1 1 calc(100% - 30px); min-width: 0; } }
@media (max-width: 767px) { .ch { flex-wrap: wrap; } .ch h2 { white-space: normal; } .ch .r { flex-shrink: 1; flex-wrap: wrap; min-width: 0; } }
/* phone: the tab row is shown scrolled to the active tab (the app scrolls it into view) */
@media (max-width: 767px) { .ptabs.node a:nth-child(-n+3), .ptabs.proj a:nth-child(-n+8) { display: none; } }
.ntr { grid-template-columns: minmax(0, 1fr) 56px 130px 90px minmax(0, 1.2fr) 130px; }
.ntr .nm { white-space: normal; overflow-wrap: anywhere; }
@media (max-width: 767px) { .ntr { grid-template-columns: minmax(0, 1fr) auto; } }
.str .meter { flex-direction: column; align-items: flex-start; gap: 4px; }
.str .meter i { width: 100%; }
.str { grid-template-columns: 120px minmax(150px, 1fr) 130px 120px auto; }
.str .meter span { white-space: normal; }
@media (max-width: 767px) { .str { grid-template-columns: minmax(0, 1fr) auto; } .str .a { grid-column: 2; grid-row: 1; } .str .a .btn { flex: 0 0 auto; height: 36px; } }
.top h1 { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.phead .meta { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; flex-shrink: 1; }
.phead h2 { flex-shrink: 2; }
@media (max-width: 767px) { .tabbar { position: static; } body { height: auto; } }
/* overlays span the whole document (fixed to the viewport in the app) so a full-page shot shows them complete */
html, body { height: auto; min-height: 100%; }
body { position: relative; }
.pathchip.ell { display: block; line-height: 20px; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
.drawer-scrim, .scrim { position: absolute; }
.scrim { align-items: flex-start; padding-top: 90px; }
.dialog { max-height: none; }
.drawer { position: absolute; bottom: auto; min-height: 100vh; }
@media (max-width: 767px) { body.has-drawer .app, body.has-drawer .tabbar, body.has-drawer .drawer-scrim { display: none; } body.has-drawer .drawer { position: relative; } }
.drawer .dbody { flex: 1 0 auto; overflow: visible; }
'''

# ---------------------------------------------------------------- icons (lucide-style strokes, 24 px viewBox)
P = {
    'dash': '<rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/>',
    'inbox': '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.5 5.1 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.9A2 2 0 0 0 16.8 4H7.2a2 2 0 0 0-1.7 1.1z"/>',
    'activity': '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
    'folder': '<path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z"/>',
    'bot': '<rect x="3" y="8" width="18" height="12" rx="2"/><path d="M12 8V4H8"/><path d="M9 13v2M15 13v2"/>',
    'server': '<rect x="2" y="3" width="20" height="8" rx="2"/><rect x="2" y="13" width="20" height="8" rx="2"/><path d="M6 7h.01M6 17h.01"/>',
    'key': '<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6M15.5 7.5l3 3L22 7l-3-3"/>',
    'jobs': '<path d="M3 17l2 2 4-4M3 7l2 2 4-4M13 6h8M13 12h8M13 18h8"/>',
    'gear': '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
    'search': '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
    'more': '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
    'check': '<path d="M20 6 9 17l-5-5"/>',
    'x': '<path d="M18 6 6 18M6 6l12 12"/>',
    'okc': '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
    'xc': '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6M9 9l6 6"/>',
    'loader': '<path d="M21 12a9 9 0 1 1-6.2-8.6"/>',
    'alert': '<path d="m21.7 18-8-14a2 2 0 0 0-3.4 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3z"/><path d="M12 9v4M12 17h.01"/>',
    'info': '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
    'help': '<circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01"/>',
    'trash': '<path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
    'play': '<path d="m6 3 14 9-14 9z"/>',
    'refresh': '<path d="M21 12a9 9 0 0 1-15 6.7L3 16M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5M3 21v-5h5"/>',
    'pause': '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
    'pkg': '<path d="M16.5 9.4 7.5 4.2M21 16V8a2 2 0 0 0-1-1.7l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.7l7 4a2 2 0 0 0 2 0l7-4a2 2 0 0 0 1-1.7z"/><path d="M3.3 7 12 12l8.7-5M12 22V12"/>',
    'plus': '<path d="M12 5v14M5 12h14"/>',
    'chev': '<path d="m9 18 6-6-6-6"/>',
    'down': '<path d="m6 9 6 6 6-6"/>',
    'pin': '<path d="M12 17v5"/><path d="M9 10.8V6h6v4.8l2 2.2v2H7v-2z"/><path d="M8 3h8"/>',
    'undo': '<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>',
    'back': '<path d="m15 18-6-6 6-6"/>',
    'stop': '<rect x="5" y="5" width="14" height="14" rx="2"/>',
    'stetho': '<path d="M4.8 2.3A.3.3 0 1 0 5 2H4a2 2 0 0 0-2 2v5a6 6 0 0 0 6 6 6 6 0 0 0 6-6V4a2 2 0 0 0-2-2h-1a.2.2 0 1 0 .3.3"/><path d="M8 15v1a6 6 0 0 0 6 6 6 6 0 0 0 6-6v-4"/><circle cx="20" cy="10" r="2"/>',
    'more-v': '<circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/>',
    'cpu': '<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3"/>',
    'ext': '<path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
    'wrench': '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9a6 6 0 0 1 7.9-7.9z"/>',
    'arrow': '<path d="M5 12h14M13 6l6 6-6 6"/>',
    'git': '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="9" r="3"/><path d="M6 9v6M18 12c0 3-3 4-9 4"/>',
}


def ic(name, cls='i', extra=''):
    return f'<svg class="{cls} {extra}" viewBox="0 0 24 24" aria-hidden="true">{P[name]}</svg>'


def pill(text, tone='gray', mono=False, title=None):
    t = f' title="{title}"' if title else ''
    return f'<span class="pill p-{tone}{" mono" if mono else ""}"{t}>{text}</span>'


def prov(src):
    return f'<span class="prov {"project" if src == "project" else ""}">{src}</span>'


def btn(text, kind='', icon=None, disabled=False, title=None, sq=False):
    cls = 'btn' + (f' {kind}' if kind else '') + (' sq' if sq else '')
    t = f' title="{title}" aria-label="{title}"' if title else ''
    return f'<button class="{cls}"{" disabled" if disabled else ""}{t}>{ic(icon) if icon else ""}{text}</button>'


def seg(options, on, label):
    b = ''.join(f'<button role="radio" aria-checked="{"true" if o == on else "false"}"{" class=on" if o == on else ""}>{o}</button>' for o in options)
    return f'<div class="seg" role="radiogroup" aria-label="{label}">{b}</div>'


def sw(on, label, dis=False):
    return f'<span class="sw{" on" if on else ""}{" dis" if dis else ""}" role="switch" aria-checked="{"true" if on else "false"}" aria-label="{label}"></span>'


def tag(t):
    return f'<span class="tag">{t}</span>'


def chip(t, on=False, n=None, tone=''):
    c = f'<span class="n {tone}">{n}</span>' if n is not None else ''
    return f'<a class="chip{" on" if on else ""}">{t}{c}</a>'


def card(title, body, right='', desc='', cls=''):
    r = f'<div class="r">{right}</div>' if right else ''
    d = f'<div class="cdesc">{desc}</div>' if desc else ''
    return f'<section class="card {cls}"><header class="ch"><h2>{title}</h2>{r}</header>{d}{body}</section>'


# ---------------------------------------------------------------- shell
NAV = [('dash', 'Dashboard', None), ('inbox', 'Inbox', '5'), ('activity', 'Activity', None), ('folder', 'Projects', None),
       ('bot', 'Global controller', None), ('server', 'Nodes', None), ('key', 'Accounts', None), ('jobs', 'Jobs', None),
       ('gear', 'Settings', None)]
GLOBAL_SUB = ['General', 'Security', 'Git', 'Registry', 'Tools', 'MCP', 'Automations', 'Skills', 'Prompt builder',
              'Templates', 'Notifications', 'Preview DNS', 'Secrets', 'API tokens', 'Updates &amp; backups',
              'Diagnostics', 'About']
PROJECT_SUB = ['General', 'MCP', 'Skills', 'Prompts', 'Tools', 'Registry', 'Secrets', 'Danger zone']
PTABS = ['Controller', 'Board', 'Milestones', 'Runs', 'Chats', 'Workbench', 'Containers', 'Memory', 'Repos',
         'Automations', 'Runbooks', 'Settings']
NODE_TABS = ['Overview', 'Resources', 'Runs', 'Devices &amp; GPUs', 'Tools', 'Settings', 'System', 'Logs']
KB = 'Квартирна бухгалтерія'
KB_LONG = 'Квартирна бухгалтерія та облік комунальних платежів за кожен місяць'


def shell(title, nav_on, body, top_title, overlay=''):
    nav = ''.join(
        f'<a class="{"on" if n == nav_on else ""}">{ic(i, "i i18")}{n}{f"<span class=badge>{b}</span>" if b else ""}</a>'
        for i, n, b in NAV)
    proj = lambda n, m, c: f'<div class="proj"><span class="dot" style="background:var(--{c})"></span><span>{n}</span><span class="m">{m}</span></div>'
    pinned = proj('Shop', 'dev', 'green') + proj('Sync Music', 'test', 'green')
    recent = proj(KB, 'idle', 'gray') + proj('TCL TV cleanup', 'idle', 'gray')
    tab_on = {'Settings': 'More', 'Projects': 'Projects', 'Nodes': 'Nodes'}.get(nav_on, nav_on)
    tabs = ''.join(f'<a class="{"on" if t == tab_on else ""}">{ic(i, "i i18")}{t}{"<span class=badge2></span>" if t == "Inbox" else ""}</a>' for i, t in
                   [('dash', 'Home'), ('inbox', 'Inbox'), ('folder', 'Projects'), ('server', 'Nodes'), ('more', 'More')])
    return f'''<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>VM-877 · {title}</title><style>{CSS}</style></head>
<body{' class="has-drawer"' if 'class="drawer"' in overlay else ''}><div class="app">
<aside class="side"><div class="logo"><span class="mark">V</span>VibeMachine</div><nav class="nav">{nav}</nav>
<h6>Pinned</h6>{pinned}<h6>Recent</h6>{recent}
<div class="foot nav"><a>{ic("info", "i i18")}About <span class="mono tx3 s11">0.4.0</span></a><a>{ic("pause", "i i18")}Collapse</a></div></aside>
<div class="main"><header class="top"><h1>{top_title}</h1><div class="search">{ic("search")}Search…<kbd>Ctrl K</kbd></div><span class="sicon" hidden>{ic("search", "i i18")}</span><span class="live">live</span></header>
{body}
</div></div>
<nav class="tabbar">{tabs}</nav>
{overlay}
</body></html>
'''


def subnav(items, on):
    out = ''.join(f'<a class="{"on" if s == on else ""}">{s}</a>' for s in items)
    return f'<nav class="subnav" aria-label="Settings sections">{out}<hr><a class="hist link">History &amp; undo</a></nav>'


def subtabs(on, project=False, reqs=2):
    if project:
        items = [('Tools', None), ('Advanced (Nix)', None)]
        items = [('Tools', None)]
        return ''
    items = [('Tools', f'<span class="n ac">{reqs}</span>' if reqs else ''), ('Projects', '<span class="n">5</span>'),
             ('Advanced (Nix)', '')]
    return '<nav class="subtabs" aria-label="Tools views">' + ''.join(
        f'<a class="{"on" if t == on else ""}">{t}{n or ""}</a>' for t, n in items) + '</nav>'


INTRO = ('One list of tools for every node. Nix installs the system packages underneath; its revision, store and '
         'cleanup are under <a>Advanced (Nix)</a>.')


def global_page(title, view, inner, overlay='', reqs=2, intro=INTRO):
    body = f'''<div class="content"><div class="settings">{subnav(GLOBAL_SUB, 'Tools')}
<div style="min-width:0"><div class="ssearch">{ic("search")}Search settings…</div>
<div class="crumb"><b>Settings</b><span>/</span><span>Tools</span>{"<span>/</span><span>" + view + "</span>" if view != "Tools" else ""}</div>
<p class="intro">{intro}</p>
{subtabs(view, reqs=reqs)}
<div class="stack">{inner}</div></div></div></div>'''
    return shell(title, 'Settings', body, 'Settings', overlay)


def project_header(name, tab, slug='shop', meta='shop · prio 0 · 2 repos'):
    tabs = ''.join(f'<a class="{"on" if t == tab else ""}">{t}</a>' for t in PTABS)
    return f'''<div class="phead"><div class="row"><h2 style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">{name}</h2>{pill("active", "green")}<span class="meta">{meta}</span>
<span style="margin-left:auto;display:flex;gap:8px" class="hide-m">{btn("Pause", icon="pause")}{btn("Run now", "primary", "play")}</span></div></div>
<nav class="ptabs proj">{tabs}</nav>'''


def project_page(title, name, inner, overlay='', meta='shop · prio 0 · 2 repos', intro=''):
    body = project_header(name, 'Settings', meta=meta) + f'''<div class="content"><div class="settings">{subnav(PROJECT_SUB, 'Tools')}
<div style="min-width:0"><div class="ssearch">{ic("search")}Search settings…</div>
<div class="crumb"><b>Settings</b><span>/</span><span>Tools</span></div>
<p class="intro">{intro}</p>
<div class="stack">{inner}</div></div></div></div>'''
    return shell(title, 'Projects', body, name, overlay)


# ---------------------------------------------------------------- data
NODES = [('pi5-master', 'arm64'), ('pi4-builder', 'arm64'), ('nuc-amd64', 'amd64')]
# per-node state: (kind, version)  kind: ok | old | pend | fail | miss | exc | off
OK = lambda v: [('ok', v)] * 3


def dots(states):
    cls = {'ok': '', 'old': 'y', 'pend': 'b', 'fail': 'r', 'miss': 'o', 'exc': 'x', 'off': 'g'}
    tips = {'ok': 'installed', 'old': 'older version', 'pend': 'installing', 'fail': 'failed', 'miss': 'not installed',
            'exc': 'excluded on this node', 'off': 'unreachable'}
    return '<span class="dots">' + ''.join(
        f'<span class="dot9 {cls[k]}" title="{NODES[i][0]}: {v or tips[k]}"></span>' for i, (k, v) in enumerate(states)) + '</span>'


def nv(states, ondemand=False):
    """NodeVersions: the version text + NodeStatusDots."""
    vers = [v for k, v in states if k in ('ok', 'old') and v]
    kinds = [k for k, _ in states]
    if 'fail' in kinds:
        n = [NODES[i][0] for i, k in enumerate(kinds) if k == 'fail'][0]
        txt = f'<span class="v r">failed on {n}</span>'
    elif not vers:
        txt = '<span class="v t3">' + ('on demand' if ondemand else ('installing' if 'pend' in kinds else '—')) + '</span>'
    elif len(set(vers)) > 1:
        txt = f'<span class="v y" title="{" · ".join(sorted(set(vers)))}">{len(set(vers))} versions</span>'
    elif 'pend' in kinds:
        txt = f'<span class="v">{vers[0]}</span><span class="tx3" style="font-family:var(--sans);font-size:11px">+ installing</span>'
    else:
        txt = f'<span class="v">{vers[0]}</span>'
    return f'<span class="nv">{txt}{dots(states)}</span>'


def mmeta(src, states, size, ondemand=False):
    return f'<span class="m-meta">{tag(src)}{nv(states, ondemand)}<span>{size}</span></span>'


def trow(name, desc, src, states, size, on, star=False, pills='', ondemand=False, cls='', label=None, control=None):
    s = '<span class="star" title="Recommended">★</span>' if star else ''
    w = '<span class="w on">every node</span>' if on else '<span class="w">on demand</span>'
    if control is None:
        control = (w + sw(on, f'Preinstall {name} on every node')) if src != 'image' else '<span class="w">in the run image</span>'
    return f'''<li class="tr {cls}"><div class="who"><span class="l1"><span class="nm">{name}</span>{s}{pills}</span><span class="d" title="{desc}">{desc}</span></div>
<span class="src">{tag(src)}</span><span class="nvc">{nv(states, ondemand and not on)}</span><span class="sz">{size}</span><span class="ins">{control}</span>{mmeta(src, states, size, ondemand and not on)}</li>'''


def grp(title, c):
    return f'<li class="grp">{title}<span class="c">{c}</span></li>'


def colh(last='Preinstall'):
    return f'<li class="colh"><span>Tool</span><span>Source</span><span>Version on nodes</span><span class="r szh">Size</span><span class="r">{last}</span></li>'


def legend():
    return ('<div class="legend"><span>' + dots([('ok', 'x')])[:-7] + '</span> installed</span>'
            '<span><span class="dot9 b"></span> installing</span><span><span class="dot9 r"></span> failed</span>'
            '<span><span class="dot9 o"></span> not on that node</span><span><span class="dot9 x"></span> excluded</span>'
            '<span class="mono">pi5-master · pi4-builder · nuc-amd64</span></div>')


MISS3 = [('miss', None)] * 3


def catalog_rows(selected=None, changed=('shellcheck',), with_custom_new=True, project=False):
    def r(*a, **k):
        if a[0] == selected:
            k['cls'] = 'sel'
        elif a[0] in changed:
            k['cls'] = 'chg'
        return trow(*a, **k)
    pin_jq = pill('pinned', 'tx2', title='packages.pins.jq = a1b2c3d')
    custom = pill('custom', 'blue')
    rows = [
        grp('Coding agents', '2 of 2 on every node'),
        r('claude', 'Claude Code CLI (Anthropic); needs a login per account', 'tool', OK('2.1.325'), '370 MB', True, True, pill('login', 'tx3')),
        r('codex', 'Codex CLI (OpenAI); needs a login per account', 'tool', OK('0.141.0'), '430 MB', True, True,
          pill('login', 'tx3') + pill('update', 'yellow', title='0.142.1 available')),
        grp('Browser testing', '1 of 5 on every node'),
        r('playwright', 'Playwright + headless Chromium for e2e tests and screenshots', 'tool', OK('1.65.2'), '730 MB', True, True),
        r('playwright-webkit', 'WebKit engine for Playwright (Safari-like rendering)', 'tool',
          [('ok', '1.65.2'), ('miss', None), ('miss', None)], '250 MB', False, ondemand=True),
        r('lighthouse', 'Performance, accessibility and SEO audits of a page', 'tool', MISS3, '60 MB', False, ondemand=True),
        '<li><a class="more">Show 2 more in Browser testing</a></li>',
        grp('Search', '3 of 3 on every node'),
        r('ripgrep', 'Fast recursive text search (rg); agents use it constantly', 'nix', OK('14.1.1'), '6 MB', True, True),
        r('fd', 'Fast file finder, saner than find', 'nix', OK('10.2.0'), '4 MB', True),
        r('ast-grep', 'Structural code search and rewrite (sg)', 'nix', OK('0.39.6'), '30 MB', True),
        grp('Data', '3 of 4 on every node'),
        r('jq', 'JSON processing in shell: API responses, configs, vibem --json', 'nix', OK('1.7.1'), '2 MB', True, True, pin_jq),
        r('yq', 'YAML/TOML/XML processing (compose files, CI configs)', 'nix', OK('4.47.1'), '10 MB', True),
        r('sqlite', 'SQLite shell for inspecting app databases', 'nix', OK('3.50.4'), '9 MB', True),
        grp('Code quality', '2 of 4 on every node'),
        r('gitleaks', 'Scan commits for leaked secrets before push', 'nix', OK('8.28.0'), '20 MB', True),
        r('shellcheck', 'Lint shell scripts agents write', 'nix', MISS3, '10 MB', 'shellcheck' in changed, ondemand=True,
          pills=pill('unsaved', 'ac') if 'shellcheck' in changed else ''),
        r('hadolint', 'Lint Dockerfiles (project run images)', 'nix', MISS3, '10 MB', False, ondemand=True),
        grp('Language toolchains', '3 of 19 on every node'),
        r('go', 'Go toolchain', 'nix', OK('1.24.9'), '250 MB', True),
        r('bun', 'Bun runtime and package manager', 'nix', [('ok', '1.2.21'), ('fail', None), ('ok', '1.2.21')], '95 MB', True),
        r('temurin-bin', 'Java 21 (Eclipse Temurin JDK) for Gradle/Maven projects', 'nix', OK('21.0.8'), '190 MB', True),
        '<li><a class="more">Show 16 more in Language toolchains</a></li>',
        grp('MCP servers', '2 of 5 on every node'),
        r('mcp-playwright', 'Browser control for agents (Playwright MCP)', 'mcp', OK('0.0.41'), '45 MB', True, True),
        r('mcp-context7', 'Up-to-date library documentation (Context7)', 'mcp', OK('1.0.17'), '30 MB', True, True),
        grp('In the run image', 'built in'),
        r('pnpm', 'pnpm via corepack — in the run image', 'image', OK('10.18.0'), '—', True),
        grp('Custom', '3 entries · added by you'),
        r('docker-client', 'Docker CLI only (docker, compose plugin) for docker_in_run', 'nix', OK('28.4.0'), '70 MB', True, pills=custom),
        r('python313packages-opencv4', 'Open Computer Vision Library with more than 2500 algorithms (python313Packages.opencv4)', 'nix',
          [('ok', '4.11.0'), ('ok', '4.11.0'), ('pend', None)], '210 MB', False, pills=custom + pill('pinned', 'tx2'), ondemand=True),
    ]
    if with_custom_new:
        rows.append(r('imagemagick', 'Create, edit, compose or convert bitmap images (convert, magick)', 'nix', MISS3, '41 MB', True,
                      pills=custom + pill('new · unsaved', 'ac')))
    return ''.join(rows)


def catalog_card(selected=None, view='List', rows=None, chips_on='All'):
    chips = ''.join(chip(t, t == chips_on, n, tone) for t, n, tone in [
        ('All', 71, ''), ('On every node', 38, ''), ('★ Recommended', 12, ''), ('Updates', 1, 'y'), ('Problems', 1, 'r'),
        ('Custom', 3, '')])
    tb = f'''<div class="toolbar"><span class="sfield">{ic("search")}Filter the catalog<kbd>/</kbd></span>
<span class="select hide-m">Any source</span>{seg(["List", "By node"], view, "View")}</div>
<div class="toolbar" style="border-bottom:1px solid var(--bd)"><div class="chips" role="group" aria-label="Tool filters">{chips}</div></div>'''
    body = tb + f'<ul class="tl" aria-label="Tool catalog">{colh()}{rows if rows is not None else catalog_rows(selected)}</ul>' + legend()
    return card('Catalog', body, right='<span>71 tools · <b class="mono tx">38</b> on every node · ≈ <b class="mono tx">2.6 GB</b> per node</span>')


def requests_block(items=None):
    items = items or [
        ('ffmpeg-headless', '7.1.1', '58 MB', 'Sync Music', 'dev run 01M94Y2K', 'SM-118',
         'Need ffprobe to read track durations in the import tests', 'not on the agent allowlist'),
        ('poppler-utils', '25.07.0', '24 MB', KB, 'test run 01M94Z0C', 'KB-41',
         'pdftotext for the invoice PDF fixtures', 'not on the agent allowlist'),
    ]
    cards = ''
    for nm, ver, sz, proj, run, task, why, reason in items:
        cards += f'''<div class="req"><div class="h"><span class="nm">{nm}</span><span class="mono tx3 s12">{ver} · {sz}</span>{tag("nix")}{pill("not in catalog", "tx3")}</div>
<div class="why"><q>{why}</q></div>
<div class="meta">{proj} · <span class="mono">{run}</span> · <a class="link mono">{task}</a> · waiting 4 min · asks because it is {reason}</div>
<div class="acts">{btn("Approve", "acc", "check")}{btn("Reject")}</div></div>'''
    return (f'<div class="sechead">Requests from agents <span class="n">{len(items)}</span><span class="tx3 hint" style="text-transform:none;letter-spacing:0;font-weight:400;margin-left:auto">'
            'Approving adds it to that project\'s list; the run waits and continues</span></div><div class="reqs">' + cards + '</div>')


def updates_card():
    body = f'''<div class="upd"><div class="h"><b>codex</b><span class="tx3">0.141.0</span>{ic("arrow", "i i13")}<span class="yellow">0.142.1</span>{tag("tool")}</div>
<div class="s">policy <span class="mono">notify</span> · smoke test passed on pi5-master 12 min ago · running sessions keep their version</div>
<div class="acts">{btn("Install on 3 nodes")}{btn("Skip 0.142.1")}</div></div>'''
    return card('Updates waiting for you', body, right='<span class="mono">1</span>')


def nix_result(nm, ver, desc, size, act, pills=''):
    return f'''<li class="nr"><div class="who"><span class="l1"><span class="nm">{nm}</span>{pills}</span><span class="d">{desc}</span></div>
<span class="ver">{ver}</span><span class="sz">{size}</span><span class="act">{act}</span><span class="m-meta" style="display:none"></span></li>'''


def add_btn(menu=False):
    m = ''
    if menu:
        m = '''<div class="menu" role="menu"><div class="lbl">Add imagemagick_light to</div>
<a class="on" role="menuitem">Every node<small>Global list · becomes a custom catalog entry</small></a>
<hr><div class="lbl">A project's list</div>
<a role="menuitem">Shop<small>Its runs only · Nix profile on every node</small></a>
<a role="menuitem">Sync Music</a><a role="menuitem">Квартирна бухгалтерія</a><a role="menuitem" class="tx3">More projects…</a></div>'''
    return f'<span class="menuwrap"><span class="splitbtn">{btn("Add", icon="plus")}{btn("", icon="down", title="Add to a project")}</span>{m}</span>'


def add_card(query='magick', state='results', menu=False, project=None):
    scope = f'{project}\'s list' if project else 'every node'
    head = f'''<div class="toolbar"><span class="sfield wide{" focus" if query else ""}">{ic("search")}{f'<span class="val">{query}</span><span class="caret"></span>' if query else 'Search nixpkgs — e.g. imagemagick, ffmpeg, postgresql_17'}</span>
<span class="revchip hide-m" title="packages.nixpkgs">nixpkgs <b>nixos-26.05</b> · 3f2a9c1</span></div>'''
    if state == 'results':
        rows = (nix_result('imagemagick', '7.1.2-3', 'Software suite to create, edit, compose or convert bitmap images', '41 MB',
                           f'<span class="ok">{ic("check", "i i13")}Added to {scope}</span>{btn("", icon="undo", title="Undo")}', pill('new custom entry', 'blue'))
                + nix_result('imagemagick_light', '7.1.2-3', 'ImageMagick without X11, Ghostscript and the heavy delegates', '18 MB', add_btn(menu))
                + nix_result('graphicsmagick', '1.3.45', 'Swiss army knife of image processing (gm)', '15 MB', add_btn())
                + nix_result('python313Packages.wand', '0.6.13', 'ctypes-based simple ImageMagick binding for Python', '2 MB', add_btn()))
        foot = 'A package that is not in the catalog becomes a <b class="tx2">Custom</b> catalog entry when you add it, so it shows in the catalog above from now on.'
        body = head + f'<ul class="tl" aria-label="nixpkgs results">{rows}</ul><div class="addfoot">{ic("info")}<span>{foot}</span></div>'
    else:
        body = head + state
    return card('Add any package', body, right='<span>12 400+ packages in nixpkgs</span>')


def savebar(text, n):
    return f'''<div class="savebar"><span class="t"><b class="tx">Save · {n} changes</b> <span class="hide-m">— {text}</span></span>{btn("Discard")}{btn(f"Save {n} change" + ("s" if n != 1 else ""), "primary")}</div>'''


SAVE_TXT = 'shellcheck and imagemagick (new custom entry) go to every node; nodes install them at the next sync, running sessions are not touched'

# ---------------------------------------------------------------- 01 Tools (global)
def a01():
    inner = requests_block() + updates_card() + catalog_card() + add_card() + savebar(SAVE_TXT, 2)
    return global_page('Settings › Tools', 'Tools', inner)


# ---------------------------------------------------------------- 02 By node (VersionMatrix)
def a02():
    def row(name, src, vals, pol, pin='–', cls=()):
        tds = ''
        for i, v in enumerate(vals):
            c = cls[i] if i < len(cls) else ''
            tds += f'<td class="{c}">{v}</td>'
        p = f'<span class="select">{pol}</span>' if pol else '<span class="tx3" style="font-family:var(--sans)">with nixpkgs</span>'
        return f'<tr><td class="tn">{name}</td><td>{tag(src)}</td>{tds}<td>{p}</td><td class="pinc">{pin}</td></tr>'
    heads = ''.join(f'<th class="node">{n}<small>{a}</small></th>' for n, a in NODES)
    rows = (
        '<tr class="grp"><td colspan="7">Tools (policy and pin per tool)</td></tr>'
        + row('claude', 'tool', ['2.1.325', '2.1.325', '2.1.325'], 'auto')
        + row('codex', 'tool', ['0.141.0 → 0.142.1', '0.141.0 → 0.142.1', '0.141.0 → 0.142.1'], 'notify', cls=('y', 'y', 'y'))
        + row('playwright', 'tool', ['1.65.2', '1.65.2', '1.65.2'], 'manual', '<span class="mono">Shop: 1.64.1</span>')
        + row('playwright-webkit', 'tool', ['1.65.2', '—', '—'], 'notify', cls=('', 't3', 't3'))
        + row('mcp-playwright', 'mcp', ['0.0.41', '0.0.41', '0.0.41'], 'auto')
        + '<tr class="grp"><td colspan="7">Nix packages (versions follow the nixpkgs revision)</td></tr>'
        + row('ripgrep', 'nix', ['14.1.1', '14.1.1', '14.1.1'], None)
        + row('jq', 'nix', ['1.7.1', '1.7.1', '1.7.1'], None, '<span class="mono" title="pinned 2026-11-20">a1b2c3d</span>')
        + row('go', 'nix', ['1.24.9', '1.24.9', '1.24.9'], None)
        + row('bun', 'nix', ['1.2.21', 'failed', '1.2.21'], None, cls=('', 'r', ''))
        + row('docker-client', 'nix', ['28.4.0', '28.4.0', '28.4.0'], None)
        + row('python313packages-opencv4', 'nix', ['4.11.0', '4.11.0', 'installing'], None, '<span class="mono">a1b2c3d</span>', cls=('', '', 't3'))
        + row('hadolint', 'nix', ['—', '—', '—'], None, cls=('t3', 't3', 't3'))
    )
    table = f'''<div class="vm-wrap"><table class="vmx" aria-label="Tool versions per node"><thead><tr><th>Tool</th><th>Source</th>{heads}<th>Update policy</th><th>Pin</th></tr></thead>
<tbody>{rows}</tbody></table></div>'''
    chips = ''.join(chip(t, t == 'On every node', n, tone) for t, n, tone in [
        ('All', 71, ''), ('On every node', 38, ''), ('★ Recommended', 12, ''), ('Updates', 1, 'y'), ('Problems', 1, 'r'), ('Custom', 3, '')])
    tb = f'''<div class="toolbar"><span class="sfield">{ic("search")}Filter the catalog<kbd>/</kbd></span>
<span class="select hide-m">Any source</span>{seg(["List", "By node"], "By node", "View")}<span class="end">{btn("Check for updates", icon="refresh")}</span></div>
<div class="toolbar"><div class="chips">{chips}</div></div>'''
    foot = ('<div class="cfoot">Yellow = a newer version is waiting (policy notify or manual) · — = not on that node · '
            'A version here is what new sessions get; a running session keeps the version it started with. '
            'Tool pins write <span class="mono">tools.pins</span>, Nix pins <span class="mono">packages.pins</span> (a nixpkgs commit). '
            'Click a row for its drawer.</div>')
    c = card('Catalog', tb + table + foot, right='<span>12 shown of 38 on every node</span>')
    return global_page('Settings › Tools · By node', 'Tools', c)


# ---------------------------------------------------------------- 03 / 04 drawers
def drawer(head, sections, footer):
    return f'''<div class="drawer-scrim"></div><aside class="drawer" role="dialog" aria-label="Tool details">{head}<div class="dbody">{"".join(sections)}</div><footer>{footer}</footer></aside>'''


def dsec(title, body, key=''):
    k = f'<span class="k">{key}</span>' if key else ''
    return f'<section class="dsec"><h3>{title}{k}</h3>{body}</section>'


def a03():
    head = f'''<header><div class="t"><h2>claude <span class="star" style="color:var(--ac);font-size:13px">★</span>{tag("tool")}{pill("login", "tx3")}</h2>
<span class="d">Claude Code CLI (Anthropic); needs a login per account</span></div>{btn("", icon="x", title="Close", sq=True)}</header>'''
    facts = '''<div class="facts2"><span class="k">Category</span><span class="v">Coding agents</span>
<span class="k">Size</span><span class="v mono">370 MB per node</span><span class="k">Licence</span><span class="v">proprietary (Anthropic terms)</span>
<span class="k">Check</span><span class="v mono">claude --version</span><span class="k">Installs to</span><span class="v mono">&lt;node-data&gt;/tools/claude/&lt;version&gt;/</span></div>'''
    install = (seg(['Every node', 'On demand'], 'Every node', 'Install')
               + '<p>Every node: installed on each node now and kept current. On demand: installed on a node the first time a run there needs it.</p>'
               + '<div class="chkl" aria-label="Nodes">' + ''.join(
                   f'<label><span class="box on">{ic("check")}</span><span class="mono tx">{n}</span><span class="tx3">{a}</span></label>' for n, a in NODES)
               + '</div><p>Untick a node to skip it there (<span class="mono">tools.exclude.&lt;node&gt;</span>).</p>')
    vers = ('<table class="nvt">' + ''.join(
        f'<tr><td class="n">{n}</td><td class="v">2.1.325</td><td>{pill("ok", "green")}</td><td class="tx3">3 d ago</td><td class="a">{btn("Roll back to 2.1.318", title=f"Roll back claude on {n} to 2.1.318") if i == 0 else btn("Roll back", title=f"Roll back claude on {n} to 2.1.318")}</td></tr>'
        for i, (n, a) in enumerate(NODES)) + '</table>'
            + f'<div class="pinbox"><span class="tx3 s12">Newest: <span class="mono tx2">2.1.325</span> · checked 2 h ago</span>{btn("Check now", icon="refresh")}</div>')
    policy = (seg(['Auto', 'Notify', 'Manual'], 'Auto', 'Update policy')
              + '<p>Auto: a new version is smoke-tested on one node, then installed on all. Notify: it waits for you on this page. Manual: only when you press Update.</p>')
    pin = (f'<div class="pinbox"><span class="field mono"><span class="ph">e.g. 2.1.325</span></span>{btn("Pin current (2.1.325)", icon="pin")}</div>'
           '<p>Not pinned: new sessions get the newest installed version.</p>'
           '<div class="pinned">Shop pins <span class="mono">2.1.318</span> in its own settings <a class="link" style="margin-left:auto">Open →</a></div>')
    used = '<p>On every node, so every project\'s runs have it. Accounts that use it: 3 (Accounts page).</p>'
    sections = [dsec('About', facts), dsec('Install', install, 'tools.preinstall'), dsec('Versions on nodes', vers),
                dsec('Updates', policy, 'tools.policy.claude'), dsec('Pin', pin, 'tools.pins.claude'), dsec('Used by', used)]
    footer = f'<span class="tx3 s12">Changes join the page\'s Save bar</span><span class="sp">{btn("Close")}</span>'
    rows = catalog_rows(selected='claude', changed=(), with_custom_new=False)
    inner = catalog_card(selected='claude', rows=rows)
    return global_page('Tool drawer · claude', 'Tools', inner, drawer(head, sections, footer))


def a04():
    nm = 'python313packages-opencv4'
    head = f'''<header><div class="t"><h2>{nm}{tag("nix")}{pill("custom", "blue")}{pill("pinned", "tx2")}</h2>
<span class="d">Open Computer Vision Library with more than 2500 algorithms, for image and video processing in Python projects</span></div>{btn("", icon="x", title="Close", sq=True)}</header>'''
    facts = f'''<div class="facts2"><span class="k">nixpkgs attr</span><span class="v mono">python313Packages.opencv4</span>
<span class="k">Category</span><span class="v"><span class="select">Custom</span></span>
<span class="k">Size</span><span class="v mono">210 MB per node</span><span class="k">Licence</span><span class="v">Apache-2.0</span>
<span class="k">Added</span><span class="v">by you · 2026-12-01 · moved from the old shared package list</span></div>'''
    install = (seg(['Every node', 'On demand'], 'On demand', 'Install')
               + '<p>Not on the every-node list. These project lists add it, so their runs have it on every node:</p>'
               + f'<div class="chiplist"><span class="pathchip ell" title="{KB_LONG}">{KB_LONG}</span><span class="pathchip">Photo archive indexer</span></div>')
    vers = ('<table class="nvt">'
            f'<tr><td class="n">pi5-master</td><td class="v">4.11.0</td><td>{pill("ok", "green")}</td><td class="tx3">2 projects</td><td class="a"></td></tr>'
            f'<tr><td class="n">pi4-builder</td><td class="v">4.11.0</td><td>{pill("ok", "green")}</td><td class="tx3">1 project</td><td class="a"></td></tr>'
            f'<tr><td class="n">nuc-amd64</td><td class="v">—</td><td>{pill("installing", "blue")}</td><td class="tx3">sync 3 min</td><td class="a">{btn("Job", title="Open the package_sync job")}</td></tr>'
            '</table>')
    policy = '<p>Nix packages move with the nixpkgs revision: when you update it under <a class="link">Advanced (Nix)</a>, the diff lists this package\'s new version first. No per-tool policy.</p>'
    pin = (f'<div class="pinned">{ic("pin", "i i13")}Pinned at nixpkgs <span class="mono">a1b2c3d</span> · 2026-11-20 · <span class="mono">4.11.0</span>'
           f'<span style="margin-left:auto">{btn("Unpin")}</span></div>'
           '<p>Unpinned, it would follow the revision (<span class="mono">3f2a9c1</span> has 4.12.0).</p>')
    sections = [dsec('About', facts), dsec('Install', install, 'tools.preinstall'), dsec('Versions on nodes', vers),
                dsec('Updates', policy), dsec('Pin', pin, 'packages.pins')]
    footer = f'{btn("Remove from catalog…", "danger", "trash")}<span class="sp">{btn("Close")}</span>'
    rows = catalog_rows(selected=nm, changed=(), with_custom_new=False)
    inner = catalog_card(selected=nm, rows=rows, chips_on='All')
    return global_page('Tool drawer · custom Nix entry', 'Tools', inner, drawer(head, sections, footer))


# ---------------------------------------------------------------- 05 search states
def cap(t):
    return f'<div class="cap">{t}</div>'


def a05():
    searching = add_card('ffmpeg', f'<div class="note" style="display:flex;gap:8px;align-items:center">{ic("loader", "i", "spin")}Searching nixos-26.05…</div>')
    catalog_hit = add_card('rip', '<ul class="tl">' + nix_result('ripgrep', '14.1.1', 'Utility that combines the usability of The Silver Searcher with the raw speed of grep', '6 MB',
                                                               f'<span class="ok">{ic("check", "i i13")}On every node</span>', pill('in catalog', 'teal'))
                       + nix_result('ripgrep-all', '0.10.9', 'Ripgrep, but also search in PDFs, E-Books, Office documents, zip, tar.gz', '35 MB', add_btn())
                       + nix_result('hadolint', '2.12.0', 'Dockerfile linter (catalog name: hadolint)', '10 MB', add_btn(), pill('in catalog', 'teal'))
                       + '</ul><div class="addfoot">' + ic('info') + '<span>Catalog entries keep their curated name and category; adding them here is the same as switching them on above.</span></div>')
    menu = add_card('magick', 'results', menu=True)
    none = add_card('vibemagic', '<div class="empty"><b>No package called “vibemagic” in nixos-26.05</b><span class="tx3">Check the spelling or search by what it does (e.g. “pdf to text”). Packages outside nixpkgs (npm, pip, cargo) belong in the project itself.</span></div>')
    noindex = add_card('', f'<div class="notice">{ic("alert")}<span>No node has built the nixpkgs index for <span class="mono">nixos-26.05</span> yet, so search is not available. It builds with the next sync (≈ 2 min on pi5-master).</span><span class="acts">{btn("Sync now", icon="refresh")}</span></div>')
    err = add_card('ffmpeg', f'<div class="notice red">{ic("alert")}<span>Search failed: pi5-master did not answer in 10 s (node busy).</span><span class="acts">{btn("Retry", icon="refresh")}</span></div>')
    inner = (cap('Searching') + searching + cap('Catalog matches and an outside package') + catalog_hit
             + cap('Add ▾ open: every node or a project') + menu
             + cap('No results') + none + cap('Index not built yet') + noindex + cap('Error') + err)
    return global_page('Add any package · states', 'Tools', inner)


# ---------------------------------------------------------------- 06 page states
def a06():
    skel = ''.join(f'<div class="skr"><span><span class="sk" style="width:{w}%"></span><span class="sk" style="width:{w2}%;margin-top:6px;height:10px"></span></span>'
                   f'<span class="sk hm"></span><span class="sk hm"></span><span class="sk hm"></span><span class="sk" style="width:34px;height:20px;border-radius:999px;justify-self:end"></span></div>'
                   for w, w2 in [(30, 60), (24, 70), (36, 50), (28, 64), (20, 58)])
    loading = card('Catalog', '<ul class="tl">' + colh() + '</ul>' + skel, right='<span class="sk" style="width:120px"></span>')
    error = card('Catalog', f'<div class="notice red">{ic("alert")}<span>Could not load the tool catalog: 502 from the master (it restarted 20 s ago).</span><span class="acts">{btn("Retry", icon="refresh")}</span></div>')
    empty = card('Catalog', '<div class="toolbar"><div class="chips">' + chip('All', False, 71) + chip('On every node', True, 0) + chip('★ Recommended', False, 12) + '</div></div>'
                 + f'<div class="empty"><b>Nothing is installed on every node</b><span class="tx3">Tools install on demand: the first run that needs one installs it on its node, which makes that run start slower. '
                   f'The recommended set (Claude Code, Codex, Playwright, ripgrep, jq …) is ≈ 1.3 GB per node.</span>{btn("Preinstall the recommended set (12)")}<a class="link s12">Show the whole catalog</a></div>')
    nonode = card('Catalog', f'<div class="notice">{ic("info")}<span>No node is ready, so versions are unknown (shown as —). The list still saves; nodes install it when they come back.</span><span class="acts">{btn("Open Nodes")}</span></div>'
                  + '<ul class="tl">' + colh()
                  + trow('claude', 'Claude Code CLI (Anthropic); needs a login per account', 'tool', [('off', None)] * 3, '370 MB', True, True)
                  + trow('ripgrep', 'Fast recursive text search (rg)', 'nix', [('off', None)] * 3, '6 MB', True, True)
                  + '</ul>' + '<div class="cfoot">Check for updates is disabled: updates are checked on a ready node.</div>')
    inner = cap('Loading') + loading + cap('Error') + error + cap('Empty: nothing on every node') + empty + cap('No ready node') + nonode
    return global_page('Tools · states', 'Tools', inner, reqs=0)


# ---------------------------------------------------------------- 07 Projects sub-tab
def a07():
    def prow(name, color, chips, n, extra=''):
        cl = ''.join(f'<span class="tag">{c}</span>' for c in chips) if chips else '<span class="tx3 s12">Nothing added — its runs use the every-node list</span>'
        return f'''<div class="prow"><span class="pn"><span class="dot" style="background:var(--{color})"></span><span title="{name}">{name}</span></span>
<div class="chiplist">{cl}{extra}</div><span class="cnt">{n}</span>{btn("Edit", icon="chev")}</div>'''
    rows = (prow('Shop', 'green', ['playwright-webkit', 'crane', 'nix:gdb', 'nix:protobuf'], '4 tools')
            + prow('Sync Music', 'green', ['nix:sox', 'nix:flac'], '2 tools', pill('1 request', 'ac'))
            + prow(KB_LONG, 'gray', ['python313packages-opencv4', 'nix:poppler-utils', 'nix:tesseract'], '3 tools', pill('1 request', 'ac'))
            + prow('Garden sensors firmware build (ESP32)', 'gray', ['nix:platformio', 'nix:esptool'], '2 tools')
            + prow('TCL TV cleanup', 'gray', [], '0'))
    default = card('Default for projects without their own list', f'''<div class="sf" style="grid-template-columns:minmax(0,1fr) auto"><div class="lab"><span class="t">Project tools default</span><span class="k">tools.project (global layer)</span></div>
<div class="bdg">{prov("global")}{btn("Edit")}</div><div class="ctl" style="grid-column:1/-1"><div class="chiplist"><span class="tag">nix:gnumake</span></div>
<span class="hint">A project that sets its own list replaces this default; it never adds to the every-node list.</span></div></div>''')
    c = card('Project lists', rows, right='<span>5 projects add tools</span>',
             desc='A project\'s list adds tools to its own runs, on top of the 38 every-node tools. <span class="mono">nix:</span> = a nixpkgs package outside the catalog (added by a controller or an approved agent request).')
    return global_page('Settings › Tools › Projects', 'Projects', c + default)


# ---------------------------------------------------------------- 08 / 09 project
def ptrow(name, desc, src, states, size, how, pills='', cls=''):
    return trow(name, desc, src, states, size, True, pills=pills, cls=cls,
                control=f'<span class="w on" style="white-space:normal;text-align:right;max-width:110px">{how}</span>{btn("", icon="x", title="Remove " + name, sq=True)}')


def project_list_card():
    rows = (colh('Install')
            + ptrow('playwright-webkit', 'WebKit engine for Playwright (Safari-like rendering)', 'tool', [('ok', '1.65.2'), ('miss', None), ('miss', None)], '250 MB',
                    'before a run, on its node', pill('pinned 1.64.1', 'tx2', title='tools.pins.playwright-webkit (project)'))
            + ptrow('crane', 'Inspect and copy container images without Docker', 'nix', OK('0.20.6'), '25 MB', 'every node · Nix', pill('custom', 'blue'))
            + ptrow('nix:gdb', 'GNU Project debugger (gdb 16.3) · approved request VM-377', 'nix', OK('16.3'), '45 MB', 'every node · Nix', pill('not in catalog', 'tx3'))
            + ptrow('nix:protobuf', 'Protocol Buffers compiler (protoc) · added by the controller', 'nix', [('ok', '32.1'), ('pend', None), ('ok', '32.1')], '30 MB',
                    'every node · Nix', pill('not in catalog', 'tx3')))
    return card('This project\'s tools', '<ul class="tl">' + rows + '</ul>',
                right=f'<span>4 tools · ≈ 326 MB</span>{prov("project")}<a class="link s12">Reset to platform default</a>',
                desc='Added to Shop\'s runs on top of the every-node list. Nix packages go into the project\'s profile on every node; tools and MCP servers install on a node before a Shop run starts there.')


def platform_card(n=38, who='Shop'):
    names = ['claude', 'codex', 'playwright', 'ripgrep', 'fd', 'ast-grep', 'jq', 'yq', 'sqlite', 'gitleaks', 'go', 'bun', 'temurin-bin',
             'mcp-playwright', 'mcp-context7', 'docker-client']
    chips = ''.join(f'<span class="tag">{x}</span>' for x in names)
    return card('From the platform (every node)', f'<div class="cb"><div class="chiplist">{chips}<a class="link s12" style="align-self:center">+ {n - len(names)} more</a></div></div>'
                + ('<div class="cfoot">Every Shop run has these. Shop pins <span class="mono">playwright</span> to <span class="mono">1.64.1</span> and <span class="mono">claude</span> to <span class="mono">2.1.318</span> (project settings). ' if who == 'Shop' else '<div class="cfoot">Every run of this project has these; it pins none of them. ')
                + 'Change the list in <a class="link">Settings › Tools</a>.</div>', right=f'<span>{n} tools · ≈ 2.6 GB</span>{prov("global")}')


def project_catalog_card():
    def ctl(state):
        if state == 'global':
            return '<span class="w">every node</span>'
        if state == 'added':
            return f'<span class="w on" style="color:var(--green)">added</span>{btn("", icon="x", title="Remove", sq=True)}'
        return btn('Add', icon='plus')
    rows = (colh('')
            + grp('Browser testing', '1 added')
            + trow('playwright', 'Playwright + headless Chromium for e2e tests and screenshots', 'tool', OK('1.65.2'), '730 MB', True, True, control=ctl('global'))
            + trow('playwright-webkit', 'WebKit engine for Playwright (Safari-like rendering)', 'tool', [('ok', '1.65.2'), ('miss', None), ('miss', None)], '250 MB', True, control=ctl('added'))
            + trow('playwright-firefox', 'Firefox engine for Playwright', 'tool', MISS3, '250 MB', False, control=ctl('add'), ondemand=True)
            + trow('lighthouse', 'Performance, accessibility and SEO audits of a page', 'tool', MISS3, '60 MB', False, control=ctl('add'), ondemand=True)
            + grp('Code quality', '')
            + trow('gitleaks', 'Scan commits for leaked secrets before push', 'nix', OK('8.28.0'), '20 MB', True, control=ctl('global'))
            + trow('hadolint', 'Lint Dockerfiles (project run images)', 'nix', MISS3, '10 MB', False, control=ctl('add'), ondemand=True)
            + '<li><a class="more">Show the whole catalog (71)</a></li>')
    chips = ''.join(chip(t, t == 'All', n) for t, n in [('All', 71), ('Not on every node', 33), ('★ Recommended', 12), ('Added here', 4)])
    tb = f'<div class="toolbar"><span class="sfield">{ic("search")}Filter the catalog<kbd>/</kbd></span><div class="chips">{chips}</div></div>'
    return card('Add from the catalog', tb + '<ul class="tl">' + rows + '</ul>')


def policy_card(src='global'):
    origin = '<a class="link s11">inherited from platform →</a>' if src == 'global' else '<span class="blue s11">overridden here</span>'
    return card('Agent requests', f'''<div class="sf"><div class="lab"><span class="t">When an agent asks for a tool{ic("help", "i help")}</span><span class="k">tools.agent_policy</span>{origin}</div>
<div class="ctl">{seg(["Allowlist", "Ask", "Allow"], "Allowlist", "Agent request policy")}<span class="hint">Allowlist: packages on the agent allowlist (Advanced (Nix)) are added at once, anything else asks you in the Inbox. Ask: every request asks. Allow: every request is added.</span></div>
<div class="bdg">{pill("owner-only", "tx3")}{prov(src)}</div></div>''')


def a08():
    req = requests_block([('mkcert', '1.4.4', '6 MB', 'Shop', 'dev run 01M94ZB1', 'SHOP-212', 'Locally-trusted TLS certs for the preview e2e tests', 'not on the agent allowlist')])
    inner = req + project_list_card() + platform_card() + project_catalog_card() + add_card('', '<div class="note">Type a package name or what it does. Adding a package that is not in the catalog lists it here as <span class="mono">nix:&lt;attr&gt;</span>, or as a new Custom catalog entry when you add it (owner).</div>', project='Shop') + policy_card()
    intro = 'Shop\'s runs get the every-node list (38 tools, set in <a>Settings › Tools</a>) plus the tools below.'
    return project_page('Project › Settings › Tools', 'Shop', inner, intro=intro)


def a09():
    empty = card('This project\'s tools', f'''<div class="empty"><b>Nothing added for this project</b><span class="tx3">Its runs get the 38 every-node tools. Add a tool from the catalog or any nixpkgs package below; agents can also ask with <span class="mono">vibem tool add &lt;name&gt;</span>.</span></div>''',
                 right=f'<span>0 tools</span>{prov("global")}<span class="tx3 s11">platform default (empty)</span>')
    search = add_card('tesseract', '<ul class="tl">' + nix_result('tesseract', '5.5.1', 'OCR engine (Tesseract) with the English traineddata', '38 MB', add_btn())
                      + nix_result('tesseract4', '4.1.3', 'Older OCR engine (Tesseract 4)', '34 MB', add_btn())
                      + nix_result('python313Packages.pytesseract', '0.3.13', 'Python wrapper for Google’s Tesseract-OCR engine — a very long description that wraps on phones to check two-line clamping', '1 MB', add_btn())
                      + '</ul>', project='this project')
    inner = empty + platform_card(who=None) + search + policy_card('project')
    intro = 'This project\'s runs get the every-node list (38 tools, set in <a>Settings › Tools</a>) plus the tools below.'
    return project_page('Project › Tools · empty, long name', KB_LONG, inner, meta='kvartyrna-bukhhalteriia · prio 2 · 1 repo', intro=intro)


# ---------------------------------------------------------------- 10 Advanced (Nix)
def advanced_inner():
    migrate = f'''<div class="notice" style="margin:0">{ic("alert")}<span><b>Old package lists are not migrated yet.</b> 3 packages in <span class="mono">packages.shared</span> and 4 in two projects' <span class="mono">packages.project</span> are still installed from there, but only the tool lists are edited now. The migration moves them into the tool lists; no node loses a package.</span><span class="acts">{btn("Preview migration…")}</span></div>'''
    rev = card('nixpkgs revision', f'''<div class="cb" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><span class="revchip" title="packages.nixpkgs">nixpkgs <b>nixos-26.05</b> · 3f2a9c1 · 2026-11-28</span>
{btn("Update…", icon="refresh")}<span class="tx3 s12">9b04e7d (2026-12-05) is available · 28 packages would change</span></div>
<div class="sf" style="border-top:1px solid var(--bd)"><div class="lab"><span class="t">Channel</span><span class="k">packages.channel</span></div><div class="ctl"><span class="select mono">nixos-26.05</span><span class="hint">The branch Update… looks at. Changing it does not move the revision.</span></div><div class="bdg">{prov("default")}</div></div>''',
               desc='Every Nix tool\'s version comes from this one nixpkgs commit, except pinned packages. Updating shows the version diff first.')
    def srow(n, used, pct, shared, projects, last, tone=''):
        return f'''<div class="str"><span class="nm">{n}</span><span class="meter"><i><b class="{tone}" style="width:{pct}%"></b></i><span>{used}</span></span>
<span>{shared}</span><span class="hm">{projects}</span><span class="a">{btn("Sync", title=f"Sync packages on {n}")}{btn("", icon="more-v", title=f"More for {n}: collect garbage, open jobs")}</span></div>'''
    store = card('Store and sync per node', '<div class="str colh"><span>Node</span><span>Store / free disk</span><span>Every-node profile</span><span>Project profiles</span><span></span></div>'
                 + srow('pi5-master', '9.4 GB · 41 GB free', 19, pill('in sync · 41', 'green'), '5 of 5 in sync', '')
                 + srow('pi4-builder', '11.2 GB · 6.1 GB free', 65, pill('1 failed', 'red', title='bun failed: hash mismatch'), '4 of 4 in sync', '', 'y')
                 + srow('nuc-amd64', '8.7 GB · 180 GB free', 5, pill('syncing 40/41', 'blue'), '3 of 5 · syncing', ''),
                 right=f'{btn("Sync all nodes", icon="refresh")}{btn("Collect garbage…")}',
                 desc='Sync installs each node\'s profiles from the tool lists (runs automatically after every list change). Garbage collection removes store paths no profile uses; it keeps the previous generation for rollback.')
    def prow(attr, commit, ver, since, by):
        return f'<div class="pinr"><span class="nm">{attr}</span><span class="m">{commit}</span><span class="m">{ver}</span><span class="tx3 hm">{since} · {by}</span>{btn("Unpin")}</div>'
    pins = card('Pinned packages', prow('jq', 'a1b2c3d', '1.7.1', '2026-11-20', 'you') + prow('python313Packages.opencv4', 'a1b2c3d', '4.11.0', '2026-11-20', 'you'),
                right='<span class="mono">packages.pins</span>', desc='A pinned package stays at its commit when the revision moves. Pin from a tool\'s drawer.')
    allow = ''.join(f'<span class="tag">{x}<span class="xx">✕</span></span>' for x in ['ripgrep', 'fd', 'jq', 'yq-go', 'sqlite', 'gnumake', 'cmake', 'pkg-config', 'imagemagick', 'sox'])
    agents = card('Agent allowlist', f'<div class="cb"><div class="chiplist">{allow}<span class="pathchip" style="border-style:dashed">{ic("plus", "i i13")} add</span><a class="link s12" style="align-self:center">+ 14 more</a></div></div>'
                  '<div class="cfoot">With <b class="tx2">Allowlist</b> (<span class="mono">tools.agent_policy: catalog</span>) agents add these at once; anything else asks you. It is not the catalog: the catalog also has scanners and SDKs agents should not add unasked.</div>',
                  right=f'{pill("owner-only", "tx3")}<span class="mono">packages.catalog</span>')
    jobs = card('Recent Nix jobs', ''.join(
        f'<div class="job"><span class="k">{k}</span><span class="t">{t}</span><span class="p">{p}</span><span class="w">{w}</span></div>' for k, t, p, w in [
            ('package_sync', 'nuc-amd64 · every-node profile (python313Packages.opencv4)', '<i><b style="width:62%"></b></i><span class="mono s11 tx3">40/41</span>', '3 min'),
            ('package_sync', 'pi4-builder · every-node profile', pill('failed', 'red') + '<a class="link s12">Logs</a>', '22 min'),
            ('package_gc', 'pi5-master · freed 2.3 GB', pill('succeeded', 'green'), 'yesterday'),
        ]), right='<a class="link s12">All jobs →</a>')
    return migrate + rev + store + pins + agents + jobs


def a10():
    return global_page('Settings › Tools › Advanced (Nix)', 'Advanced (Nix)', advanced_inner(),
                       intro='The machinery under the tool list. You rarely need it: the tool list decides what is installed; this page decides from which nixpkgs commit, and keeps the store tidy.')


def dialog(title, body, footer, width=640):
    return f'''<div class="scrim"><div class="dialog" role="dialog" aria-label="{title}" style="max-width:{width}px"><header><h2>{title}</h2>{btn("", icon="x", title="Close", sq=True)}</header>
<div class="body">{body}</div><footer>{footer}</footer></div></div>'''


def a11():
    def r(a, f, t, cls=''):
        return f'<div class="r {cls}"><span class="a">{a}</span><span class="b">{f} → <span class="to">{t}</span></span></div>'
    body = f'''<p style="margin:0 0 10px"><span class="revchip">3f2a9c1 · 2026-11-28</span> {ic("arrow", "i i13")} <span class="revchip"><b>9b04e7d</b> · 2026-12-05</span></p>
<div class="dl"><div class="h"><span>On your lists · 6 of 28 change</span><span>every node + projects</span></div>
{r("go", "1.24.9", "1.24.11")}{r("ripgrep", "14.1.1", "14.1.2")}{r("bun", "1.2.21", "1.2.23")}{r("gitleaks", "8.28.0", "8.29.1")}{r("docker-client", "28.4.0", "28.5.1")}{r("nix:gdb · Shop", "16.3", "17.1")}
<div class="h"><span>Pinned · stay</span><span>2</span></div>
<div class="r"><span class="a">jq</span><span class="b tx3">1.7.1 · pinned a1b2c3d</span></div><div class="r"><span class="a">python313Packages.opencv4</span><span class="b tx3">4.11.0 · pinned a1b2c3d</span></div></div>
<p class="s12 tx3" style="margin:10px 0 0">22 more packages change only in their dependencies. Nodes download ≈ 640 MB at the next sync; running sessions keep the old store paths until they end. The previous revision stays one click away in History &amp; undo.</p>'''
    footer = f'<span class="left">writes packages.nixpkgs · audited</span>{btn("Cancel")}{btn("Move to 9b04e7d", "primary")}'
    return global_page('Update nixpkgs · diff', 'Advanced (Nix)', advanced_inner(), dialog('Update nixpkgs to 9b04e7d?', body, footer))


def a12():
    def r(n, what, gb):
        return f'<div class="chk"><span class="box on">{ic("check")}</span><span class="what">{n}<small>{what}</small></span><span class="mono s12 tx2">≈ {gb}</span></div>'
    body = ('<p style="margin:0 0 6px">Removes store paths no profile uses on the ticked nodes. The current and the previous generation of every profile stay, so a rollback still works.</p>'
            + r('pi5-master', '3 old generations · 412 unused paths', '2.1 GB') + r('pi4-builder', '5 old generations · 960 unused paths (disk 89 % full)', '4.6 GB')
            + '<div class="chk"><span class="box"></span><span class="what">nuc-amd64<small>skipped while its sync runs</small></span><span class="mono s12 tx3">—</span></div>')
    footer = f'<span class="left">frees ≈ 6.7 GB · runs as 2 package_gc jobs</span>{btn("Cancel")}{btn("Collect garbage on 2 nodes", "primary")}'
    return global_page('Collect garbage · preview', 'Advanced (Nix)', advanced_inner(), dialog('Collect garbage', body, footer, 560))


def a13():
    def r(t, cls='add', b=''):
        return f'<div class="r {cls}"><span class="a">{t}</span><span class="b">{b}</span></div>'
    body = f'''<p style="margin:0 0 10px">Dry run — nothing has changed yet. Each layer becomes one config change (History &amp; undo).</p>
<div class="dl"><div class="h"><span>Platform · packages.shared → tools.preinstall</span><span>3</span></div>
{r("+ docker-client", b="catalog: custom (already)")}{r("+ crane", b="new custom entry")}{r("+ gnumake", b="new custom entry")}
<div class="h"><span>Shop · packages.project → tools.project</span><span>2</span></div>
{r("+ nix:valgrind", b="")}{r("+ nix:strace", b="")}
<div class="h" title="{KB_LONG}"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">{KB} · packages.project → tools.project</span><span>2</span></div>
{r("+ nix:poppler-utils", b="")}{r("+ nix:tesseract", b="")}
<div class="h"><span>Removed after apply</span><span>legacy keys</span></div>
{r("packages.shared · packages.project (3 layers)", "del", "read until the deprecation ends")}</div>
<div class="okline" style="margin-top:10px">{ic("okc")}<span>Derived Nix profiles are the same on all 3 nodes and 5 projects. <b>No node loses a package.</b></span></div>'''
    footer = f'<span class="left">POST /tools/migrate · owner only</span>{btn("Cancel")}{btn("Apply migration", "primary")}'
    return global_page('Migration · dry run', 'Advanced (Nix)', advanced_inner(), dialog('Move the old package lists into the tool lists', body, footer, 680))


def a14():
    body = f'''<p style="margin:0 0 8px">Removes <span class="mono tx">python313packages-opencv4</span> from the catalog and from every list that names it:</p>
<div class="dl"><div class="r del"><span class="a" title="{KB_LONG}">{KB_LONG}</span><span class="b">project list</span></div>
<div class="r del"><span class="a">Photo archive indexer</span><span class="b">project list</span></div>
<div class="r"><span class="a">packages.pins · python313Packages.opencv4</span><span class="b">pin removed</span></div></div>
<p class="s12 tx3" style="margin:10px 0 0">Nodes drop it at the next sync (frees ≈ 210 MB each after garbage collection). Running sessions keep it until they end. Agents of those projects can ask for it again.</p>'''
    footer = f'{btn("Cancel")}{btn("Remove python313packages-opencv4", "danger", "trash")}'
    inner = catalog_card(rows=catalog_rows(changed=(), with_custom_new=False))
    return global_page('Remove a custom tool', 'Tools', inner, dialog('Remove python313packages-opencv4?', body, footer, 560))


# ---------------------------------------------------------------- 15 / 16 node page
def node_header(name, status, tone, on='Tools'):
    facts = (f'<span class="f">{ic("cpu")}<b>arm64</b> · 4 cores</span><span class="f">RAM <b>3.8 GB</b></span><span class="f tx3 hm">no GPU</span><span class="sep"></span>'
             '<span class="f hm">runtimes <span class="tag">docker</span></span><span class="sep"></span><span class="f">vibem <b>0.4.0</b> · proto 31</span>'
             f'<span class="f tx3">{"heartbeat 2 s ago" if tone == "green" else "last heartbeat 14:02 (38 min ago)"}</span>')
    def tab(t):
        cnt = {'Runs': '<span class="cnt">1</span>', 'Tools': '<span class="cnt">42</span>' + ('<span class="warn" title="1 failed"></span>' if tone == 'green' else '')}.get(t, '')
        return f'<a class="{"on" if t == on else ""}">{t}{cnt}</a>'
    acts = btn('Diagnose', icon='stetho') + btn('Cordon', icon='pause') + btn('Drain…', icon='stop') + btn('', icon='more-v', sq=True, title='More: rename, remove node')
    return f'''<div class="nhead"><a class="back">{ic("back")}Nodes</a><div class="row1"><span class="statusdot" style="--c:var(--{tone})"></span><h2>{name}</h2>{pill(status, tone)}<div class="acts">{acts}</div></div>
<div class="facts">{facts}</div></div><nav class="ptabs node" aria-label="Node sections">{"".join(tab(t) for t in NODE_TABS)}</nav>'''


def ntr(name, src, ver, st, frm, pol, acts='', cls=''):
    return f'<div class="ntr {cls}"><span class="nm">{name}</span><span class="src">{tag(src)}</span><span class="v">{ver}</span><span class="st">{st}</span><span class="from" title="{frm}">{frm}</span><span class="a pol">{pol}</span><span class="a">{acts}</span></div>'


def node_tools(offline=False):
    ok = pill('ok', 'green')
    head = '<div class="ntr colh"><span>Tool</span><span>Source</span><span>Version</span><span>State</span><span>From</span><span>Policy</span></div>'
    head = head.replace('<span>Policy</span></div>', '<span class="r" style="text-align:right">Policy</span></div>')
    # policy column folded into actions to keep 6 columns
    def row(n, s, v, st, f, a='', cls=''):
        return f'<div class="ntr {cls}"><span class="nm">{n}</span><span class="src">{tag(s)}</span><span class="v">{v}</span><span class="st">{st}</span><span class="from" title="{f}">{f}</span><span class="a">{a}</span></div>'
    rb = btn('Roll back', title='Roll back to the previous version', disabled=offline)
    rows = (
        '<div class="ntr colh"><span>Tool</span><span>Source</span><span>Version</span><span>State</span><span>From</span><span></span></div>'
        + '<div class="grp" style="background:var(--s2);padding:6px 16px;border-bottom:1px solid var(--bd);font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--tx2)">Every node · 38</div>'
        + ('' if offline else row('bun<span class="d" style="display:block;font-family:var(--sans);font-weight:400;font-size:11px;color:var(--red);white-space:normal">hash mismatch while fetching from cache.nixos.org · 22 min ago</span>', 'nix', '—', pill('failed', 'red'), 'every node', btn('Retry', title='Retry the sync') + btn('Logs'), 'err'))
        + row('claude', 'tool', '2.1.325', ok if not offline else pill('last known', 'tx3'), 'every node · policy auto', rb)
        + row('codex', 'tool', '0.141.0 <span class="yellow">→ 0.142.1</span>', pill('update', 'yellow') if not offline else pill('last known', 'tx3'), 'every node · policy notify', btn('Update', disabled=offline))
        + row('playwright', 'tool', '1.65.2', ok if not offline else pill('last known', 'tx3'), 'every node · policy manual', rb)
        + row('ripgrep', 'nix', '14.1.1', ok if not offline else pill('last known', 'tx3'), 'every node')
        + row('jq', 'nix', '1.7.1', ok if not offline else pill('last known', 'tx3'), 'every node · pinned a1b2c3d')
        + '<a class="more">Show all 38</a>'
        + '<div class="grp" style="background:var(--s2);padding:6px 16px;border-bottom:1px solid var(--bd);font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--tx2)">Project lists · 4</div>'
        + row('python313packages-opencv4', 'nix', '4.11.0', ok if not offline else pill('last known', 'tx3'), f'project · {KB_LONG}')
        + row('crane', 'nix', '0.20.6', ok if not offline else pill('last known', 'tx3'), 'project · Shop')
        + row('nix:gdb', 'nix', '16.3', ok if not offline else pill('last known', 'tx3'), 'project · Shop')
        + row('nix:protobuf', 'nix', '—', pill('installing', 'blue') if not offline else pill('unknown', 'tx3'), 'project · Shop · sync 1 min')
        + '<div class="grp" style="background:var(--s2);padding:6px 16px;border-bottom:1px solid var(--bd);font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--tx2)">Skipped on this node · 1</div>'
        + row('playwright-firefox', 'tool', '—', pill('excluded', 'tx3'), 'every node · tools.exclude.pi4-builder', btn('Include', disabled=offline), 'exc')
    )
    sumline = ('<div class="sumline"><b>42</b> tools · last known at 14:02 · <b>1</b> skipped here' if offline else '<div class="sumline"><b>42</b> tools · <b>39</b> ok · <b>1</b> installing · '
               + ('' if offline else '<b class="red">1</b> failed · <b>1</b> update · <b>1</b> skipped here')
               + f'<span class="sp">{btn("Check for updates", icon="refresh", disabled=offline)}</span></div>')
    tools = card('Tools on this node', sumline + rows,
                 right='<a class="link s12">Edit the lists in Settings › Tools →</a>',
                 desc='What new sessions on this node get: the every-node list minus what is skipped here, plus the lists of projects that ran here.')
    def prof(n, ver, st, gen):
        return f'<div class="profile"><span class="nm" title="{n}">{n}</span><span class="v">{ver}</span><span>{st}</span><span class="v hm">{gen}</span></div>'
    nix = card('Nix on this node',
               f'''<div class="cb" style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;border-bottom:1px solid var(--bd)"><span class="meter"><i><b class="y" style="width:65%"></b></i><span>store 11.2 GB · 6.1 GB disk free</span></span>
<span style="margin-left:auto;display:flex;gap:8px">{btn("Sync now", icon="refresh", disabled=offline)}{btn("Collect garbage…", disabled=offline)}</span></div>'''
               + prof('every-node profile', '41 packages', pill('1 failed', 'red') if not offline else pill('last known', 'tx3'), 'generation 47')
               + prof('project · Shop', '3 packages', pill('syncing 2/3', 'blue') if not offline else pill('last known', 'tx3'), 'generation 12')
               + prof(f'project · {KB_LONG}', '3 packages', pill('in sync', 'green') if not offline else pill('last known', 'tx3'), 'generation 4')
               + prof('project · Sync Music', '2 packages', pill('in sync', 'green') if not offline else pill('last known', 'tx3'), 'generation 9'),
               right='<a class="link s12">Advanced (Nix) →</a>')
    return tools + nix


def node_page(title, name, status, tone, inner, banner=''):
    body = node_header(name, status, tone) + banner + f'<div class="content"><div class="stack">{inner}</div></div>'
    return shell(title, 'Nodes', body, 'Nodes')


def a15():
    return node_page('Node › Tools', 'pi4-builder', 'ready', 'green', node_tools())


def a16():
    banner = f'<div class="banner">{ic("alert")}<span><b>pi4-builder is unreachable</b> since 14:02. The versions below are the last ones it reported; actions come back when it reconnects.</span><span class="acts">{btn("Diagnose", icon="stetho")}</span></div>'
    return node_page('Node › Tools · unreachable', 'pi4-builder', 'unreachable', 'red', f'<div class="stale">{node_tools(offline=True)}</div>', banner)


ARTBOARDS = {
    '01-tools.html': a01, '02-by-node.html': a02, '03-drawer-tool.html': a03, '04-drawer-custom-nix.html': a04,
    '05-add-package-states.html': a05, '06-page-states.html': a06, '07-projects.html': a07,
    '08-project-tools.html': a08, '09-project-empty-long.html': a09, '10-advanced-nix.html': a10,
    '11-dialog-update-nixpkgs.html': a11, '12-dialog-gc.html': a12, '13-dialog-migrate.html': a13,
    '14-dialog-remove-custom.html': a14, '15-node-tools.html': a15, '16-node-unreachable.html': a16,
}

if __name__ == '__main__':
    for name, fn in ARTBOARDS.items():
        (OUT / name).write_text(fn())
    print(f'wrote {len(ARTBOARDS)} artboards to {OUT}')
