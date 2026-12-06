"""Writes the VM-928 artboards: standalone HTML files with kit.css + inbox.css inlined (no server, no network, no script).
Run from anywhere:  python3 docs/design/proposals/VM-928/build.py
Every artboard is responsive (the same file is the 1280 px and the 390 px artboard) and themed by prefers-color-scheme
(dark by default, light when the browser asks for it), so each file gives four screenshots."""
from pathlib import Path

OUT = Path(__file__).resolve().parent
CSS = (OUT / 'kit.css').read_text() + '\n' + (OUT / 'inbox.css').read_text() + '''
/* artboards are full-page screenshots: fixed things (toasts, tab bar, bulk bar, overlays) are drawn at the end of the
   page or over the whole document instead of the viewport */
html, body { height: auto; min-height: 100%; }
body { position: relative; }
.scrim { position: absolute; align-items: flex-start; padding-top: 110px; }
.dialog { max-height: none; }
.toasts { position: absolute; }
.bulkbar { position: static; }
@media (max-width: 767px) { .tabbar { position: static; } .scrim { padding-top: 60px; padding-left: 8px; padding-right: 8px; } }
.top h1 { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.content { max-width: 1240px; }
'''



def _frame_css():
    # The phone frames (artboards 11, 12) show phone cards on the desktop sheet too: repeat inbox.css' phone rules
    # (one rule per line) scoped to .frame.
    src = (OUT / 'inbox.css').read_text()
    block = src[src.index('@media (max-width: 767px) {'):].split('\n')[1:]
    keep = ('.ic', '.opt', '.bundle', '.tg', '.tgh', '.pg', '.pgh', '.selecting', '.bsum', '.rd .quick')
    out = []
    for line in block:
        line = line.strip()
        if '{' not in line or line.startswith('/*'):
            continue
        sel, rest = line.split('{', 1)
        sels = [x.strip() for x in sel.split(',')]
        if not any(x.startswith(keep) for x in sels):
            continue
        out.append(', '.join('.frame ' + x for x in sels) + ' {' + rest)
    out.append('.frame .btn { height: 44px; } .frame .btn.sq { width: 44px; } .frame .btn.sm { height: 32px; } .frame .btn.sq.sm { width: 32px; }')
    out.append('.frame .ic .opts .btn { height: 44px; }')
    return '\n'.join(out)


CSS += _frame_css()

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
    'gear': '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1 7 17M17 7l2.1-2.1"/>',
    'search': '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
    'more': '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
    'more-v': '<circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/>',
    'check': '<path d="M20 6 9 17l-5-5"/>',
    'x': '<path d="M18 6 6 18M6 6l12 12"/>',
    'okc': '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
    'xc': '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6M9 9l6 6"/>',
    'loader': '<path d="M21 12a9 9 0 1 1-6.2-8.6"/>',
    'alert': '<path d="m21.7 18-8-14a2 2 0 0 0-3.4 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3z"/><path d="M12 9v4M12 17h.01"/>',
    'info': '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
    'help': '<circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01"/>',
    'chev': '<path d="m9 18 6-6-6-6"/>',
    'down': '<path d="m6 9 6 6 6-6"/>',
    'undo': '<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>',
    'back': '<path d="m15 18-6-6 6-6"/>',
    'msg': '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
    'clock': '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
    'heart': '<path d="M19 14c1.5-1.5 3-3.2 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.8 0-3 .5-4.5 2-1.5-1.5-2.7-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4 3 5.5l7 7z"/><path d="M3.2 12h4.3l1.5-3 2 6 1.5-3h4.3"/>',
    'bell-off': '<path d="M8.7 3A6 6 0 0 1 18 8c0 2.3.5 4.1 1.1 5.4M17 17H3s3-2 3-9c0-.7.1-1.4.3-2"/><path d="M10.3 21a1.9 1.9 0 0 0 3.4 0M2 2l20 20"/>',
    'shield': '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
    'clip': '<rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="m9 14 2 2 4-4"/>',
    'lock': '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    'news': '<path d="M4 22h16a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v16a2 2 0 0 1-2 2zm0 0a2 2 0 0 1-2-2v-9c0-1.1.9-2 2-2h2"/><path d="M18 14h-8M15 18h-5M10 6h8v4h-8z"/>',
    'up': '<circle cx="12" cy="12" r="10"/><path d="m16 12-4-4-4 4M12 16V8"/>',
    'bulb': '<path d="M9 18h6M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z"/>',
    'brain': '<path d="M12 5a3 3 0 1 0-5.9.9A4 4 0 0 0 4 13a4 4 0 0 0 4 6h1V5.8M12 5a3 3 0 1 1 5.9.9A4 4 0 0 1 20 13a4 4 0 0 1-4 6h-1"/>',
    'pause': '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
    'note': '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
    'paper': '<path d="m22 2-7 20-4-9-9-4z"/><path d="M22 2 11 13"/>',
    'image': '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>',
    'filter': '<path d="M22 3H2l8 9.5V19l4 2v-8.5z"/>',
    'star': '<path d="M12 2l3.1 6.3 6.9 1-5 4.9 1.2 6.8L12 17.8 5.8 21l1.2-6.8-5-4.9 6.9-1z"/>',
    'list': '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
    'sel': '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="m9 12 2 2 4-4"/>',
    'kb': '<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>',
    'hand': '<path d="M18 11V6a2 2 0 0 0-4 0M14 10V4a2 2 0 0 0-4 0v2M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.9-6-2.4l-3.6-3.6a2 2 0 0 1 2.8-2.8L7 15"/>',
    'arrowr': '<path d="M5 12h14M13 6l6 6-6 6"/>',
    'arrowl': '<path d="M19 12H5M11 6l-6 6 6 6"/>',
    'refresh': '<path d="M21 12a9 9 0 0 1-15 6.7L3 16M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5M3 21v-5h5"/>',
    'wifi-off': '<path d="M2 2l20 20M8.5 16.5a5 5 0 0 1 7 0M5 13a10 10 0 0 1 5.2-2.8M19 13a10 10 0 0 0-2.3-1.6M2 8.8a15 15 0 0 1 4.2-2.6M22 8.8A15 15 0 0 0 11 5M12 20h.01"/>',
    'link': '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
    'ext': '<path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
}


def ic(name, cls='i', extra=''):
    return f'<svg class="{cls} {extra}" viewBox="0 0 24 24" aria-hidden="true">{P[name]}</svg>'


def pill(text, tone='gray', mono=False, title=None):
    t = f' title="{title}"' if title else ''
    return f'<span class="pill p-{tone}{" mono" if mono else ""}"{t}>{text}</span>'


def btn(text, kind='', icon=None, disabled=False, title=None, sq=False, extra=''):
    cls = 'btn' + (f' {kind}' if kind else '') + (' sq' if sq else '')
    t = f' title="{title}" aria-label="{title}"' if title else ''
    return f'<button class="{cls}"{" disabled" if disabled else ""}{t}{extra}>{ic(icon) if icon else ""}{text}</button>'


def kbd(k):
    return f'<span class="kbd">{k}</span>'


def chip(t, on=False, n=None, tone='', icon=None):
    c = f'<span class="n {tone}">{n}</span>' if n is not None else ''
    return f'<a class="chip{" on" if on else ""}">{ic(icon) if icon else ""}{t}{c}</a>'


def seg(options, on, label):
    b = ''.join(
        f'<button role="radio" aria-checked="{"true" if o[0] == on else "false"}"{" class=on" if o[0] == on else ""}>{o[0]}<span class="n {o[2] if len(o) > 2 else ""}">{o[1]}</span></button>'
        for o in options)
    return f'<div class="seg" role="radiogroup" aria-label="{label}">{b}</div>'


def cbx(state=''):
    inner = ic('check') if state == 'on' else ''
    return f'<span class="cbx {state}" role="checkbox" aria-checked="{"true" if state == "on" else "mixed" if state == "mix" else "false"}">{inner}</span>'


def ub(text, tone, icon=None):
    return f'<span class="ub {tone}">{ic(icon) if icon else ""}{text}</span>'


# ---------------------------------------------------------------- shell
NAV = [('dash', 'Dashboard', None), ('inbox', 'Inbox', '23'), ('activity', 'Activity', None), ('folder', 'Projects', None),
       ('bot', 'Global controller', None), ('server', 'Nodes', None), ('key', 'Accounts', None), ('jobs', 'Jobs', None),
       ('gear', 'Settings', None)]
KB = 'Квартирна бухгалтерія'
KB_LONG = 'Квартирна бухгалтерія та облік комунальних платежів за кожен місяць'


def shell(title, body, overlay='', top_extra='', badge='23', body_cls=''):
    def navlink(i, n, b):
        bb = badge if n == 'Inbox' else b
        on = 'on' if n == 'Inbox' else ''
        return f'<a class="{on}">{ic(i, "i i18")}{n}' + (f'<span class=badge>{bb}</span>' if b else '') + '</a>'
    nav = ''.join(navlink(i, n, b)
        for i, n, b in NAV)
    proj = lambda n, m, c, b='': f'<div class="proj"><span class="dot" style="background:var(--{c})"></span><span>{n}</span><span class="m">{b or m}</span></div>'
    pinned = proj('Shop', 'dev', 'green', '<span style="color:var(--ac)">9</span>') + proj('Sync Music', 'test', 'green', '<span style="color:var(--ac)">2</span>')
    recent = proj(KB, 'idle', 'gray', '<span style="color:var(--ac)">3</span>') + proj('TCL TV cleanup', 'idle', 'gray')
    tabs = ''.join(
        f'<a class="{"on" if t == "Inbox" else ""}">{ic(i, "i i18")}{t}{f"<span class=tb>{badge}</span>" if t == "Inbox" else ""}</a>'
        for i, t in [('dash', 'Home'), ('inbox', 'Inbox'), ('folder', 'Projects'), ('server', 'Nodes'), ('more', 'More')])
    spacer = '<div style="height:96px"></div>' if 'class="toasts"' in overlay else ''
    return f'''<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>VM-928 · {title}</title><style>{CSS}
.tabbar a .tb {{ position: absolute; top: 5px; left: calc(50% + 4px); min-width: 16px; height: 15px; padding: 0 3px; border-radius: 4px; background: var(--ac); color: var(--acTx); font-size: 10px; font-weight: 700; display: grid; place-items: center; }}
</style></head>
<body class="{body_cls}"><div class="app">
<aside class="side"><div class="logo"><span class="mark">V</span>VibeMachine</div><nav class="nav">{nav}</nav>
<h6>Pinned</h6>{pinned}<h6>Recent</h6>{recent}
<div class="foot nav"><a>{ic("info", "i i18")}About <span class="mono tx3 s11">0.4.1</span></a><a>{ic("pause", "i i18")}Collapse</a></div></aside>
<div class="main"><header class="top"><h1>Inbox</h1>{top_extra}<div class="search">{ic("search")}Search…<kbd>Ctrl K</kbd></div><span class="live">live</span></header>
<div class="content">{body}{spacer}</div>
</div></div>
<nav class="tabbar">{tabs}</nav>
{overlay}
</body></html>
'''


# ---------------------------------------------------------------- header + toolbar
def header(stale=6, sel=False, counts=(23, 41, 2)):
    need, fyi, urg = counts
    st = (f'<span class="stalepill" title="Items whose task is done or cancelled, whose run ended, or that an answer elsewhere covered (VM-934)">'
          f'{ic("clock")}<b>{stale}</b> stale {btn("Clear", "sm")}</span>') if stale else ''
    right = (btn('Select', 'ghost', icon='sel', title=None) if not sel else btn('Done selecting', 'acc'))
    return f'''<div class="ihead"><div class="counts"><span><b class="ac">{need}</b>need you</span><span><b>{fyi}</b>FYI</span>{f'<span><b style="color:var(--red)">{urg}</b>urgent</span>' if urg else ''}</div>
<div class="sp">{st}<span class="hide-m">{right}</span><span class="hide-m">{btn(kbd("?") + " Shortcuts", "ghost")}</span></div></div>'''


TYPES_NEED = [('Questions', 14), ('Decisions', 2), ('Approvals', 3), ('Owner checks', 4), ('Proposals', 1), ('Blocked', 1)]
TYPES_FYI = [('Agent decisions', 30), ('Health', 4), ('Nodes', 1), ('Updates', 1), ('Digest', 1)]


def toolbar(view='All', type_on=None, project='All projects', sort='Most urgent first'):
    s = seg([('All', 64), ('Needs me', 23, 'ac'), ('FYI', 41)], view, 'Show')
    need = ''.join(chip(t, t == type_on, n) for t, n in TYPES_NEED)
    fyi = ''.join(chip(t, t == type_on, n) for t, n in TYPES_FYI)
    if view == 'Needs me':
        chips = need
    elif view == 'FYI':
        chips = fyi
    else:
        chips = need + '<span class="chipsep"></span>' + fyi
    return f'''<div class="itool">{s}<div class="sp"><span class="select">{project}</span><span class="select">{sort}</span><span class="select hide-m">Open</span></div>
<div class="typechips" role="group" aria-label="Type">{chips}</div></div>'''


# ---------------------------------------------------------------- cards
TYPE_PILL = {
    'question': ('question', 'blue'), 'decision': ('decision', 'blue'), 'approval': ('approval', 'ac'),
    'owner_task': ('owner check', 'yellow'), 'proposal': ('proposal', 'yellow'), 'blocked': ('blocked', 'ac'),
    'assumption': ('agent decision', 'tx2'), 'health': ('system health', 'red'), 'node': ('node', 'tx2'),
    'update': ('updates', 'tx2'), 'digest': ('digest', 'tx2'), 'limit': ('limit', 'red'), 'request': ('controller request', 'blue'),
}


def tpill(kind):
    t, tone = TYPE_PILL[kind]
    icon = {'health': 'heart', 'owner_task': 'clip', 'approval': 'shield', 'assumption': 'bulb', 'digest': 'news', 'update': 'up'}.get(kind)
    return pill((ic(icon, 'i i13') if icon else '') + t, tone)


def opt(key, label, hint='', rec=False, neg=False, pos=False, kb=None, picked=False, disabled=False, busy=False, default=False, icon=None):
    cls = 'opt' + (' rec' if rec else '') + (' neg' if neg else '') + (' pos' if pos else '') + (' picked' if picked else '') + (' busy' if busy else '')
    if busy:
        k = ic('loader', 'i spin')
    elif icon:
        k = ic(icon)
    elif neg:
        k = ic('x')
    elif pos and not key:
        k = ic('check')
    else:
        k = key
    star = f'<span class="star">{ic("star")}recommended</span>' if rec else ''
    dflt = '<span class="star" style="color:var(--tx3)">default</span>' if default and not rec else ''
    h = f'<span class="h">{hint}</span>' if hint else ''
    kbh = f'<span class="kb">{kbd(kb)}</span>' if kb else ''
    return f'<button class="{cls}"{" disabled" if disabled else ""}><span class="k">{k}</span><span class="lb">{label}{h}</span>{star}{dflt}{kbh}</button>'


def acts(discuss=True, more=True, age=None):
    a = f'<span class="age">{age}</span>' if age else ''
    d = btn('', 'ghost sm', icon='msg', sq=True, title='Discuss with controller (c)') if discuss else ''
    m = btn('', 'ghost sm', icon='more-v', sq=True, title='More: snooze, resolve, open task, copy link') if more else ''
    return f'<span class="acts">{a}{d}{m}</span>'


def card(kind, title, body='', opts='', foot='', pills='', cls='', age='5 h', sel='', discuss=True, extra_after=''):
    cb = f'<div class="cb0">{cbx(sel)}</div>'
    o = f'<div class="opts">{opts}</div>' if opts else ''
    f = f'<div class="foot">{foot}</div>' if foot else ''
    return (f'<article class="ic {cls}{" sel" if sel == "on" else ""}">{cb}<div>'
            f'<div class="l1"><span class="pills">{tpill(kind)}{pills}</span><span class="t">{title}</span>{acts(discuss, True, age)}</div>'
            f'{body}{o}{extra_after}{f}</div></article>')


def ctx(text, open_=False, more=True):
    m = ' <a class="more">more</a>' if more and not open_ else ''
    return f'<div class="ctx{" open" if open_ else ""}">{text}</div>' + (f'<div style="margin-top:2px"><a class="more s12 link">Show context</a></div>' if more and not open_ else '')


def auto(text, soon=False):
    return f'<span class="auto{" soon" if soon else ""}">{ic("clock")}{text}</span>'


def run_link(r='run 01M95K8'):
    return f'<a class="link mono s11">{r}</a>'


def note_link():
    return f'<a class="addnote">{ic("note")}Add note</a>'


def answered(text, by='you', undo=True, sel=''):
    u = btn('Undo', 'sm', icon='undo') if undo else ''
    return (f'<article class="ic answered"><div class="cb0"><span class="okc">{ic("okc")}</span></div>'
            f'<span class="t">{text} <span class="tx3">· {by}</span></span><span>{u}</span></article>')


def bundle(text, actions, sel=None):
    c = cbx(sel) if sel is not None else ''
    return f'<div class="bundle">{c}<span class="okc" style="color:var(--tx3)">{ic("bulb")}</span><span class="t">{text}</span><span class="acts">{actions}</span></div>'


def tgroup(key, title, status, meta, cards, closed=False, sel='', no_task=False):
    k = f'<span class="key">{key}</span>' if key else ''
    t = f'<span class="ttl{" nt" if no_task else ""}">{title}</span>'
    s = pill(status[0], status[1]) if status else ''
    c = f'<div class="cards">{cards}</div>'
    return (f'<section class="tg{" closed" if closed else ""}"><header class="tgh"><span class="chev">{ic("chev")}</span>{cbx(sel)}{k}{t}{s}'
            f'<span class="meta">{meta}</span></header>{c}</section>')


def pgroup(name, dot, counts, badges, inner, closed=False, right='', sel='', global_=False):
    d = f'<span class="dot" style="background:var(--{dot})"></span>' if not global_ else ic('server', 'i tx3')
    return (f'<section class="pg{" closed" if closed else ""}"><header class="pgh"><span class="chev">{ic("chev")}</span>{cbx(sel)}{d}'
            f'<span class="nm" title="{name}">{name}</span><span class="cnt">{counts}{badges}</span><span class="r">{right}</span></header>'
            f'{"" if closed else inner}</section>')


def cnt(need, fyi):
    a = f'<span><b class="ac">{need}</b> need you</span>' if need else ''
    b = f'<span><b>{fyi}</b> FYI</span>' if fyi else ''
    return a + ('<span class="tx3">·</span>' if a and b else '') + b


# ---------------------------------------------------------------- sample cards
def q_secret(sel='', focus=False, kb=False, suggest=False, cls='urgent'):
    body = ctx('The run needs a signing secret to finish <code>webhooks/stripe.ts</code>. Today <code>STRIPE_WEBHOOK_SECRET</code> '
               'is one value for dev and prod, so a leaked dev key would also verify prod events. Proposal: '
               '<a class="link">docs/proposals/SH-214-webhooks.md</a>.')
    opts = (opt('1' if kb else 'A', 'Vault secret per environment', rec=True, kb=None)
            + opt('2' if kb else 'B', 'One shared secret for all environments')
            + opt('3' if kb else 'C', 'Ask me at deploy time') + note_link())
    foot = (run_link() + auto('default A · auto-answers in 38 min', True) + pill('blocking', 'ac')
            + ('<span class="sp kh">' + kbd('1') + kbd('2') + kbd('3') + ' answer · ' + kbd('d') + ' decline · ' + kbd('c') + ' discuss</span>' if kb else ''))
    sug = (f'<div class="suggest">{ic("bot")}<span><b>Shop controller suggests A</b> · “per-env secrets match how deploy.yml already scopes keys”</span>'
           f'<span class="sp">{btn("Apply A", "acc sm")}{btn("Open discussion", "sm")}</span></div>') if suggest else ''
    return card('question', 'Which webhook signing secret should checkout use in prod?', body, opts, foot,
                cls=cls + (' focus' if focus else ''), age='5 h', sel=sel, extra_after=sug)


def q_retry(sel=''):
    opts = (opt('A', 'Exponential backoff, 6 tries over 2 h', rec=True)
            + opt('B', 'Fixed retry every 5 min, 12 tries') + note_link())
    return card('decision', 'Retry failed webhook deliveries with exponential backoff or a fixed interval?', '', opts,
                run_link() + auto('default A · auto-answers in 3 h 10 min'), age='4 h', sel=sel)


def approval_deploy(sel=''):
    body = ('<div class="kvmini"><span class="k">What happens</span><span class="v">Deploys <span class="mono">shop:2.4.0</span> '
            '(<span class="mono">9f3c2a1</span>) to <b>prod</b>; 2 containers restart, about 20 s of 503s</span>'
            '<span class="k">Evidence</span><span class="v"><span class="green">test run 01M95J2 passed</span> · unit 412/412 · e2e 38/38 · '
            '<a class="link">report</a></span><span class="k">Asked by</span><span class="v mono s12">run 01M95K8 · merge</span></div>')
    opts = opt('', 'Approve', pos=True) + opt('', 'Reject…', neg=True) + note_link()
    return card('approval', 'Deploy shop 2.4.0 to prod', body, opts,
                '<span>Approvals never auto-answer</span><span class="mono s11">gate deploy</span>',
                pills=pill('deploy', 'tx2', mono=True), age='14 min', sel=sel)


def owner_check(sel='', expanded=False):
    steps = [('1', 'Open <code>https://shop-dev.example.com/checkout</code> on a phone'),
             ('2', 'Add any product, pay with the test card <code>4242 4242 4242 4242</code>')]
    if expanded:
        steps += [('3', 'Rotate the phone during the payment sheet'), ('4', 'The order page shows “Paid” within 10 s')]
    s = ''.join(f'<div class="s"><span class="n">{n}.</span><span>{t}</span></div>' for n, t in steps)
    more = '' if expanded else '<a class="more s12 link" style="margin-top:2px">+ 2 more steps</a>'
    body = (f'<div class="steps2">{s}{more}</div>'
            '<div style="margin-top:8px;font-size:12px;color:var(--tx3)">Already verified by <a class="link mono s11">test run 01M95H4</a> at 390 px in headless Chromium</div>')
    opts = opt('', 'Done — it works', pos=True) + opt('', 'Failed…', neg=True)
    return card('owner_task', 'Check the checkout on a real phone', body, opts,
                run_link('run 01M95H4') + '<span>Build: <span class="mono s11">main @ 7e01b9c</span></span>', age='1 d', sel=sel)


def ctrl_request(sel=''):
    body = ctx('From run 01M95K8: SH-180 “Stripe webhook endpoint” covers the same work as SH-214 and has no commits. '
               'Cancel it so the next dev run does not pick it up.', more=False)
    opts = opt('', 'Done — cancel SH-180', pos=True) + opt('', 'Declined…', neg=True)
    return card('request', 'Cancel SH-180? It duplicates SH-214', body, opts, run_link() + '<span>Never auto-answers</span>', age='2 h', sel=sel)


def health_place(sel=''):
    body = ctx('No ready node has 4 GB of free memory for a Shop dev run (requests 4 GB, largest free: 3.1 GB on pi5-master). '
               'Runs wait in the queue.', more=False)
    opts = btn('Got it', '', icon='check') + btn('Mute ▾', '', icon='bell-off')
    return card('health', 'Placement: no node can take Shop runs', body, opts, '<span class="mono s11">placement:shop</span>', cls='fyi', age='40 min', sel=sel)


def assumption(title, text, sel='', age='3 h', key='SH-231'):
    body = ctx(text, more=False)
    opts = opt('', 'OK', pos=True, rec=False, default=True) + opt('', 'Change…', icon='note') + note_link()
    opts = opts.replace('<span class="k">', '<span class="k">', 1)
    return card('assumption', title, body, opts, run_link() + auto('confirms itself in 1 d 20 h'), cls='fyi', age=age, sel=sel)


# ---------------------------------------------------------------- page bodies
def shop_group(variant='full', sel_map=None, focus=False, kb=False, suggest=False, answered_row=True):
    sm = sel_map or {}
    sh214 = (q_secret(sm.get('q1', ''), focus, kb, suggest) + q_retry(sm.get('q2', ''))
             + bundle('<b>3 agent decisions</b> on SH-214 · confirm themselves in 1 d 20 h', btn('Show', 'sm') + btn('OK all 3', 'sm', icon='check'), sm.get('b1', '')))
    g1 = tgroup('SH-214', 'Checkout: Stripe webhooks', ('waiting', 'tx2'), '<span>4 items</span><span class="mono">oldest 5 h</span>', sh214, sel=sm.get('g1', ''))
    g2 = tgroup('SH-220', 'Release 2.4 to prod', ('verified', 'teal'), '<span>1 item</span><span class="mono">14 min</span>', approval_deploy(sm.get('a1', '')))
    g3 = tgroup('SH-198', 'Mobile checkout layout', ('waiting', 'tx2'), '<span>1 item</span><span class="mono">1 d</span>', owner_check(sm.get('o1', '')), sel=sm.get('g3', ''))
    sh231 = ((answered('Answered <b>A · Keep per-run memory limits</b> on “Limit memory per run or per project?”') if answered_row else '')
             + bundle('<b>5 agent decisions</b> · confirm themselves in 1 d 4 h', btn('Show', 'sm') + btn('OK all 5', 'sm', icon='check'), sm.get('b2', '')))
    g4 = tgroup('SH-231', 'Run resource limits per project', ('in progress', 'blue'), '<span>6 items</span><span class="mono">oldest 22 h</span>', sh231, sel=sm.get('g4', ''))
    nt = tgroup('', 'Not tied to a task', None, '<span>2 items</span><span class="mono">oldest 2 h</span>', ctrl_request(sm.get('r1', '')) + health_place(sm.get('h1', '')), no_task=True)
    inner = g1 + g2 + g3 + g4 + nt
    return pgroup('Shop', 'green', cnt(9, 14), ub('1 urgent', 'red', 'alert') + ub('auto-answer in 38 min', 'yellow', 'clock'),
                  inner, right=btn('OK all 14 FYI', 'sm', icon='check'), sel=sm.get('pg', ''))


def kb_group(closed=False):
    body = ctx('Statements exported from the bank use <code>06.12.2026</code> in the web export and <code>2026-12-06</code> in the '
               'API export. The importer must pick one parser per file.', more=False)
    opts = (opt('A', 'Detect per file (both formats)', rec=True) + opt('B', 'Only «ДД.ММ.РРРР», as in the web export')
            + opt('C', 'Only ISO 8601') + note_link())
    c = card('question', 'Which date format should the PrivatBank CSV importer accept for “Дата операції”?', body, opts,
             run_link('run 01M95JQ') + auto('default A · auto-answers in 1 d'), age='9 h')
    t = tgroup('KB-41', 'Імпорт виписок ПриватБанку (CSV) та автоматичне зіставлення платежів з рахунками постачальників',
               ('in progress', 'blue'), '<span>3 items</span><span class="mono">oldest 9 h</span>',
               c + bundle('<b>2 agent decisions</b> · confirm themselves in 2 d', btn('Show', 'sm') + btn('OK all 2', 'sm', icon='check')))
    return pgroup(KB_LONG, 'gray', cnt(1, 2), '', t, closed=closed, right=btn('OK all 2 FYI', 'sm', icon='check'))


def platform_group(closed=False):
    node = card('node', '2 nodes can update to agent 0.4.1', ctx('pi4-builder and nuc-amd64 run 0.4.0. The update restarts the agent; '
                'running sessions keep going.', more=False), btn('Update all', 'acc') + btn('Resolve', ''), '<span class="mono s11">updates</span>', cls='fyi', age='6 h')
    hl = card('health', 'pi4-builder: disk 92 % full', ctx('<code>/var/lib/vibem</code> has 4.1 GB left. Prune runs as a job and shows what goes first.', more=False),
              btn('Got it', '', icon='check') + btn('Mute ▾', '', icon='bell-off') + btn('Prune…', ''), '<span class="mono s11">doctor:node.disk@pi4-builder</span>', cls='fyi', age='1 h')
    dg = card('digest', 'Morning digest · Sun 6 Dec', ctx('Overnight: 7 runs, 5 tasks done, 2 in review, 1 failed run (SM-77 blocked), 31 € of usage.', more=False),
              btn('Mark read', '', icon='check') + btn('Open digest', 'ghost'), '', cls='fyi', age='7 h', discuss=False)
    t = tgroup('', 'Not tied to a project', None, '<span>3 items</span>', node + hl + dg, no_task=True)
    return pgroup('Platform', '', cnt(0, 3), '', t, closed=closed, right=btn('OK all 3 FYI', 'sm', icon='check'), global_=True)


def closed_groups():
    return (pgroup('Sync Music', 'green', cnt(2, 3), ub('1 blocked', 'ac', 'alert'), '', closed=True, right=btn('OK all 3 FYI', 'sm', icon='check'))
            + pgroup('TCL TV cleanup', 'gray', cnt(0, 4), '', '', closed=True, right=btn('OK all 4 FYI', 'sm', icon='check')))


def toast(text, sub='', pct=62, red=False, action='Undo'):
    s = f'<small>{sub}</small>' if sub else ''
    icon = ic('alert') if red else ic('okc', 'i', 'green')
    a = f'<a class="ub2">{ic("undo") if action == "Undo" else ""}{action}</a>' if action else ''
    bar = f'<span class="bar" style="width:{pct}%"></span>' if pct else ''
    return f'<div class="toast{" red" if red else ""}" role="status">{icon}<span class="t">{text}{s}</span>{a}{bar}</div>'


def a01():
    body = (header() + toolbar() +
            f'<div class="igroups">{shop_group()}{kb_group()}{closed_groups()}{platform_group()}</div>')
    overlay = f'<div class="toasts">{toast("Answered <b>A</b> on SH-231 · Keep per-run memory limits", "Undo within 5 s · the run gets it after that")}</div>'
    return shell('List grouped by project and task', body, overlay)


# ---------------------------------------------------------------- 02 FYI filter, collapsed groups, stale
def a02():
    fl = (f'<div class="filterline">{ic("filter")}Showing <span class="tag">FYI {ic("x", "i i13")}</span><span class="tag">Agent decisions {ic("x", "i i13")}</span>'
          f'<span class="tag">Shop {ic("x", "i i13")}</span><a class="link">Clear filters</a><span style="margin-left:auto" class="tx3">Kept in the URL: <span class="mono s11">?view=fyi&amp;type=assumption&amp;project=shop</span></span></div>')
    a1 = assumption('Limit memory per run, not per project', 'Per-run limits keep one runaway session from starving the others; the project total is the sum of '
                    'its runs. Recorded in SH-231’s handoff.', age='3 h')
    a2 = assumption('Use cgroup v2 memory.high as the soft limit', '<code>memory.high</code> throttles before the OOM killer fires; '
                    '<code>memory.max</code> stays the hard limit.', age='5 h')
    a3 = assumption('Keep the old <code>resources.limits</code> keys as aliases for one release', 'So existing project configs keep working; '
                    'a warning names the new key.', age='22 h')
    t1 = tgroup('SH-231', 'Run resource limits per project', ('in progress', 'blue'), '<span>5 agent decisions</span><span class="mono">oldest 22 h</span>',
                a1 + a2 + a3 + '<a class="more s12 link" style="padding-left:2px">Show 2 more</a>', )
    t2 = tgroup('SH-214', 'Checkout: Stripe webhooks', ('waiting', 'tx2'), '<span>3 agent decisions</span><span class="mono">oldest 4 h</span>', '', closed=True)
    t3 = tgroup('SH-205', 'Product search: typo tolerance', ('done', 'green'), '<span>2 agent decisions</span>' + pill('stale', 'tx3', title='The task is done') + '<span class="mono">2 d</span>',
                card('assumption', 'Use trigram similarity ≥ 0.3 for fuzzy matches', ctx('Postgres <code>pg_trgm</code>; 0.3 found every test typo without false hits in the fixtures.', more=False),
                     btn('Resolve', '', icon='check'), '<span>Stale: <b>SH-205 is done</b> · resolves itself at 18:00 (inbox.stale = auto)</span>', cls='fyi stale', age='2 d')
                + card('assumption', 'Index product names only, not descriptions', '', btn('Resolve', '', icon='check'),
                       '<span>Stale: <b>SH-205 is done</b></span>', cls='fyi stale', age='2 d'))
    inner = t1 + t2 + t3
    g = pgroup('Shop', 'green', '<span><b>12</b> agent decisions</span>', ub('2 stale', 'blue', 'clock'), inner, right=btn('OK all 10', 'sm', icon='check') + btn('Resolve 2 stale', 'sm'))
    closed = (pgroup(KB, 'gray', '<span><b>2</b> agent decisions</span>', '', '', closed=True, right=btn('OK all 2', 'sm', icon='check'))
              + pgroup('Sync Music', 'green', '<span><b>3</b> agent decisions</span>', '', '', closed=True, right=btn('OK all 3', 'sm', icon='check')))
    note = ('<p class="tx3 s12" style="margin:12px 2px 0">Hidden by the project filter: 2 more projects have agent decisions. '
            'A click on one switches the filter to it. Groups remember open/closed per browser; a group with something urgent always opens.</p>')
    body = header() + toolbar('FYI', 'Agent decisions', 'Shop') + fl + f'<div class="igroups">{g}</div>' + note + '<div class="igroups" style="margin-top:12px;opacity:.75">' + closed + '</div>'
    return shell('FYI filter, type filter, collapsed groups, stale items', body)


# ---------------------------------------------------------------- 03 cards: questions and decisions
def cap(t, d=''):
    return f'<div class="cap2">{t}{f"<span class=d>· {d}</span>" if d else ""}</div>'


def a03():
    rec_def = q_secret()
    split = card('question', 'Which Gemini auth should the AI integration use first?',
                 ctx('The controller recommends the paid API key (owner decision on Gemini, memory 01M94Z…). The run’s own fallback, used if '
                     'nobody answers, is OAuth because it needs no secret.', more=False),
                 opt('A', 'Paid API key from the vault', rec=True) + opt('B', 'Google OAuth (device flow)', default=True) + opt('C', 'Both, API key first') + note_link(),
                 run_link('run 01M95MA') + auto('default B · auto-answers in 6 h') + '<span>recommended A by controller:vibemachine</span>', age='1 h')
    hints = card('decision', 'Where should exported invoices be stored?', '',
                 opt('A', 'Built-in git repo', 'versioned with the project, ~2 MB a month', rec=True)
                 + opt('B', 'Artifacts', 'kept 30 days, then pruned')
                 + opt('C', 'S3 bucket', 'needs a new secret and a lifecycle rule') + note_link(),
                 run_link() + auto('default A · auto-answers in 2 d'), age='2 d')
    many = card('question', 'Which locale should the first release ship?', '',
                opt('A', 'English', rec=True) + opt('B', 'Ukrainian') + opt('C', 'German') + opt('D', 'Polish')
                + '<a class="addnote">+ 2 more options</a>' + '<a class="addnote">' + ic('note') + 'Answer in words…</a>',
                run_link() + '<span>No default · waits for you</span>', age='3 h')
    qg = (f'<div class="qg"><div class="qgh">{ic("list")}<b>Payment retries</b> · 3 questions from SH-214 · run 01M95K8'
          f'<span class="qprog"><i class="on"></i><i></i><i></i></span><span class="tx3">1 of 3 answered</span>'
          f'<span class="sp">{btn("Accept 2 recommended", "sm", icon="check")}{btn("", "ghost sm", icon="msg", sq=True, title="Discuss the group")}</span></div>'
          + answered('Answered <b>A · Stripe’s retry schedule</b> on “Who retries a failed charge?”')
          + card('question', 'Notify the customer after which failed attempt?', '',
                 opt('A', 'After the last attempt only', rec=True) + opt('B', 'After every attempt') + note_link(),
                 auto('default A · auto-answers in 3 h') + '<span>Answered on its own; the run continues when all 3 are answered</span>', age='4 h')
          + card('question', 'Keep the order reserved while retrying?', '',
                 opt('A', 'Yes, up to 3 days', rec=True) + opt('B', 'No, release stock at once') + note_link(),
                 auto('default A · auto-answers in 3 h'), age='4 h')
          + '</div>')
    pending = card('question', 'Which webhook signing secret should checkout use in prod?', '',
                   opt('A', 'Vault secret per environment', rec=True, busy=True) + opt('B', 'One shared secret', disabled=True) + opt('C', 'Ask me at deploy time', disabled=True),
                   '<span>Sending A…</span>', age='5 h')
    err = card('question', 'Which webhook signing secret should checkout use in prod?', '',
               opt('A', 'Vault secret per environment', rec=True) + opt('B', 'One shared secret') + opt('C', 'Ask me at deploy time'),
               '', age='5 h', extra_after=f'<div class="err">{ic("alert")}Not sent: controller:shop answered B one minute ago. <a class="link">Show the answer</a></div>')
    noted = card('question', 'Which webhook signing secret should checkout use in prod?', '',
                 opt('A', 'Vault secret per environment', rec=True) + opt('B', 'One shared secret') + opt('C', 'Ask me at deploy time'),
                 auto('default A · auto-answers in 38 min', True), age='5 h',
                 extra_after='<div class="notebox"><div class="ta">Use the same secret names as deploy.yml (<span class="mono s11">STRIPE_WH_&lt;ENV&gt;</span>)<span class="caret"></span></div></div>'
                             '<div style="font-size:11px;color:var(--tx3);margin-top:4px">The note goes with the option you click next · Esc closes it</div>')
    done_rows = (answered('Answered <b>A · Vault secret per environment</b>', 'you · just now')
                 + answered('Answered <b>B · One shared secret</b>', 'controller:shop on your instruction · 2 min ago', undo=False)
                 + answered('Auto-answered <b>A · Exponential backoff</b> (the default)', 'auto · 09:40 · <a class="link">Change answer</a>', undo=False))
    suggest = q_secret(suggest=True, cls='')
    left = (cap('Question · recommended = default', 'auto-answer soon, blocking, urgent edge') + rec_def
            + cap('Recommended ≠ default', 'the star follows the recommendation; “default” marks what auto-answer picks') + split
            + cap('Decision with option hints') + hints
            + cap('Many options, no default') + many)
    right = (cap('Question group (VM-927)', 'one question per card, answered one by one') + qg
             + cap('Controller suggestion (from Discuss)') + suggest
             + cap('Add note open') + noted
             + cap('Sending') + pending
             + cap('Error') + err
             + cap('Answered in place', 'stays until the undo window ends, then fades out') + done_rows)
    long_ = card('question', 'Should the importer treat «Повернення коштів» rows (refunds) of a supplier that also appears under a different ЄДРПОУ code as one counterparty, or keep them apart until the owner merges them by hand in Settings?',
                 ctx('Example: «ТОВ “Київенерго Збут”» (ЄДРПОУ 41234567) and «Київенерго» (no code) in the November statement; 14 rows, 3 210,40 ₴ in total.', more=False),
                 opt('A', 'Merge automatically when the IBAN matches; list the merges in the import report so they can be undone', rec=True)
                 + opt('B', 'Keep apart; suggest a merge') + note_link(),
                 run_link('run 01M95JQ') + auto('default A · auto-answers in 1 d'), age='9 h')
    body = (header() + f'<div class="spec2"><div>{left}</div><div>{right}</div></div>' + cap('Long and non-Latin text') + long_)
    overlay = f'<div class="toasts">{toast("Answered <b>A</b> · Vault secret per environment", "SH-214 · Undo within 5 s", 70)}</div>'
    return shell('Cards · questions and decisions', body, overlay)


# ---------------------------------------------------------------- 04 cards: approvals, owner checks, proposals, blocked
def a04():
    design = card('approval', 'Review the design for VM-929: inbox grouped by project and task',
                  '<div class="kvmini"><span class="k">Design</span><span class="v"><a class="link mono s12">docs/design/proposals/VM-929/</a> · 14 artboards · 56 screenshots</span>'
                  '<span class="k">Then</span><span class="v">Approve marks the design done and lets VM-929 start</span></div>',
                  opt('', 'Approve', pos=True) + opt('', 'Request changes…', neg=True) + '<a class="addnote">' + ic('image') + 'Open screenshots</a>',
                  '<span class="mono s11">gate design</span>', pills=pill('design', 'tx2', mono=True), age='2 h')
    review = card('approval', 'Owner review: SH-198 Mobile checkout layout is verified',
                  ctx('Test run 01M95H4 verified all 4 acceptance points. The task asks for your review before it is done.', more=False),
                  opt('', 'Approve', pos=True) + opt('', 'Reject…', neg=True),
                  '<span>Reject sends it back to ready with your reason as the note</span>', age='30 min')
    pkg = card('approval', 'Install ffmpeg 7.1 for Sync Music runs', '<div class="kvmini"><span class="k">Package</span><span class="v mono s12">nixpkgs#ffmpeg_7 · 7.1 · 89 MB</span>'
               '<span class="k">Why</span><span class="v">“Transcode previews to AAC for the web player” · run 01M95LZ on SM-81</span></div>',
               opt('', 'Approve', pos=True) + opt('', 'Reject…', neg=True), '<span class="mono s11">gate package_install</span>', age='50 min')
    oc = owner_check(expanded=True)
    prop = card('proposal', 'New project: “Recipe planner” from the global controller',
                '<div class="kvmini"><span class="k">Goal</span><span class="v">Weekly meal plan + shopping list, PWA</span><span class="k">Template</span><span class="v mono s12">node-ts</span>'
                '<span class="k">Milestones</span><span class="v">M1 data model · M2 planner UI · M3 shopping list</span><span class="k">Cost</span><span class="v">≈ 6 % of the weekly window</span></div>',
                opt('', 'Approve &amp; create', pos=True) + btn('Adjust', '', icon='msg') + opt('', 'Discard…', neg=True), '<span>controller:global</span>', age='1 d')
    blocked = card('blocked', 'SM-77 needs a Spotify client secret to continue',
                   ctx('The run stopped at <code>auth/spotify.ts</code>: no secret <code>SPOTIFY_CLIENT_SECRET</code> in the vault. Add it in Settings › Secrets, or answer here.', more=False),
                   '', run_link('run 01M95LZ') + pill('blocking', 'ac'), age='3 h',
                   extra_after=f'<div class="inlineanswer"><span class="field"><span class="ph">Answer in words — Enter sends, the run continues</span></span>{btn("", "primary sq", icon="paper", title="Send")}</div>'
                               f'<div class="opts">{btn("Add the secret…", "", icon="key")}{btn("Unblock without an answer", "ghost")}</div>')
    req = ctrl_request()
    lim = card('limit', 'Claude account “main” is at its 5 h limit until 16:20', ctx('3 runs are waiting. The pool’s next account is “backup” (42 % used).', more=False),
               btn('Switch to backup', 'acc') + btn('Wait until 16:20', '') + btn('Open Accounts', 'ghost'), '<span>on_limit: ask</span>', age='12 min')
    left = (cap('Approval · gated action', 'Approve answers at once; Reject asks for a reason') + approval_deploy()
            + cap('Approval · design review') + design + cap('Approval · owner review of a verified task') + review
            + cap('Approval · package request') + pkg)
    right = (cap('Owner check', 'Done answers at once; Failed asks what you saw') + oc + cap('Proposal') + prop
             + cap('Blocked', 'free-text answer inline') + blocked + cap('Controller request') + req + cap('Limit') + lim)
    body = header() + f'<div class="spec2"><div>{left}</div><div>{right}</div></div>'
    return shell('Cards · approvals, owner checks, proposals, blocked', body)


# ---------------------------------------------------------------- 05 cards: FYI types
def a05():
    a = assumption('Limit memory per run, not per project', 'Per-run limits keep one runaway session from starving the others; the project total is the sum of its runs.')
    b_closed = bundle('<b>5 agent decisions</b> on SH-231 · confirm themselves in 1 d 4 h', btn('Show', 'sm') + btn('OK all 5', 'sm', icon='check'))
    b_open = '<div style="display:flex;flex-direction:column;gap:8px">' + (bundle('<b>3 agent decisions</b> on SH-214 · confirm themselves in 1 d 20 h', btn('Hide', 'sm') + btn('OK all 3', 'sm', icon='check'))
              + assumption('Store webhook events for 30 days', 'Long enough to replay a missed day; older rows are pruned by the nightly job.', age='4 h')
              + assumption('Verify signatures before parsing JSON', 'Rejects forged payloads before any work.', age='4 h')) + '</div>'
    hl = health_place()
    mute_menu = ('<div style="position:relative;height:190px"><div class="menu" style="left:0;top:0">'
                 '<div class="lbl">Mute placement:shop for</div><a>1 hour</a><a class="hl">4 hours</a><a>1 day</a><a>7 days</a></div></div>')
    rec = card('health', 'pi5-master: Docker daemon unreachable', '', '', pill('recovered after 3 min', 'green') + '<span class="mono s11">doctor:node.runtime@pi5-master</span>',
               cls='fyi done', age='2 h', discuss=False)
    muted = card('health', 'nuc-amd64: CPU temperature 81 °C', '', btn('Unmute', '', icon='bell-off'),
                 pill(ic('bell-off', 'i i13') + 'muted until 18:00', 'tx3') + '<span class="mono s11">doctor:node.thermal@nuc-amd64</span>', cls='fyi', age='5 h')
    node = card('node', '2 nodes can update to agent 0.4.1', ctx('pi4-builder and nuc-amd64 run 0.4.0. Running sessions keep going.', more=False),
                btn('Update all', 'acc') + btn('Resolve', ''), '<span class="mono s11">updates</span>', cls='fyi', age='6 h')
    upd = card('update', 'Updates applied overnight', ctx('claude 2.1.325 → 2.1.337 on 3 nodes · codex 0.171.0 → 0.174.0 on 3 nodes · smoke tests passed.', more=False),
               btn('Got it', '', icon='check'), '<span class="mono s11">updates-applied:2026-12-06</span>', cls='fyi', age='7 h', discuss=False)
    dg = card('digest', 'Morning digest · Sun 6 Dec', ctx('Overnight: 7 runs, 5 tasks done, 2 in review, 1 failed run (SM-77 blocked), 31 € of usage. '
              '<b>4 items need you</b>: 2 questions, 1 approval, 1 owner check.', open_=True),
              btn('Mark read', '', icon='check') + btn('Show the 4 items', 'ghost'), '<span>Resolves itself when the next digest arrives</span>', cls='fyi', age='7 h', discuss=False)
    stale = card('question', 'Which search backend for product search?', '', btn('Resolve', '', icon='check') + btn('Answer anyway', 'ghost'),
                 pill('stale', 'tx3') + '<span>SH-205 is done; run 01M93XZ ended without the answer</span>', cls='stale', age='2 d')
    left = (cap('Agent decision (assumption)', 'OK confirms; Change… asks what to do instead') + a
            + cap('FYI bundle', 'all FYI items of one task in one row') + b_closed + '<div style="height:8px"></div>' + b_open)
    right = (cap('System health', 'Got it, or mute the check') + hl + mute_menu
             + cap('Health · recovered / muted') + rec + '<div style="height:8px"></div>' + muted
             + cap('Node info') + node + cap('Updates applied') + upd + cap('Morning digest') + dg
             + cap('Stale item (VM-934)', 'dashed border; resolves itself when inbox.stale = auto') + stale)
    body = header() + f'<div class="spec2"><div>{left}</div><div>{right}</div></div>'
    return shell('Cards · FYI types', body)


# ---------------------------------------------------------------- 06/07 reason dialog
def reason_dialog(title, quote_label, quote, label, text='', state='empty', quick=None, attach=False, goes=None, send='Send', danger=False, sub=None):
    if state == 'empty':
        ta = '<div class="ta focus"><span class="caret"></span><span class="ph"> What should the run do instead? It reads this as written.</span></div>'
        err = ''
        n = '0 / 20 min'
    elif state == 'short':
        ta = f'<div class="ta bad">{text}</div>'
        err = f'<div class="errl">{ic("alert")}Say a bit more — at least 20 characters, so the run can act on it.</div>'
        n = f'{len(text)} / 20 min'
    else:
        ta = f'<div class="ta focus">{text}<span class="caret"></span></div>'
        err = ''
        n = f'{len(text)} chars'
    q = ''.join(chip(x) for x in (quick or []))
    qk = f'<div class="quick">{q}</div>' if quick else ''
    at = ''
    if attach:
        at = (f'<div class="drop"><span class="thumb"><span>phone-1.png</span></span><span class="thumb"><span>phone-2.png</span></span>'
              f'<span style="flex:1;min-width:150px">{ic("image")} Paste, drop or <a class="link">choose</a> screenshots · they go with the reason</span></div>')
    g = ''
    if goes:
        g = '<div class="goes"><b>Where it goes</b><ul>' + ''.join(f'<li>{x}</li>' for x in goes) + '</ul></div>'
    disabled = state in ('empty', 'short')
    kind = 'dangerfill' if danger else 'primary'
    s = f'<p class="lead">{sub}</p>' if sub else ''
    return (f'<div class="dialog rd" role="dialog" aria-label="{title}"><header><h2>{title}</h2>{btn("", "ghost sm", icon="x", sq=True, title="Close (Esc)")}</header>'
            f'<div class="body">{s}<div class="quote"><small>{quote_label}</small>{quote}</div>'
            f'<label class="l">{label} <span>{n}</span></label>{ta}{err}{qk}{at}{g}</div>'
            f'<footer><span class="left">{kbd("Ctrl")}{kbd("Enter")} sends · {kbd("Esc")} cancels</span>{btn("Cancel")}{btn(send, kind, disabled=disabled)}</footer></div>')


GOES_OC = ['the item’s thread (with the screenshots)', 'run <span class="mono">01M95H4</span> is still waiting: it gets the reason as a steer note',
           'a note on <b>SH-198</b>; the task goes back to <b>ready</b> (attempt 2 of 3)']


def a06():
    page = header() + toolbar() + f'<div class="igroups">{shop_group(answered_row=False)}{closed_groups()}</div>'
    d = reason_dialog('Failed: Check the checkout on a real phone', 'Owner check · SH-198 Mobile checkout layout',
                      '4 steps · build <span class="mono s12">main @ 7e01b9c</span>', 'What you saw (required)',
                      'Step 3: after rotating the phone the payment sheet closes and the cart is empty. Pixel 8, Chrome 131. Happens every time; portrait-only works.',
                      'filled', attach=True, goes=GOES_OC, send='Send — Failed', danger=True)
    overlay = f'<div class="scrim">{d}</div>'
    return shell('Dialog · Failed with a reason', page, overlay)


def a07():
    d1 = reason_dialog('Decline: Cancel SH-180?', 'Controller request · from run 01M95K8', 'Cancel SH-180? It duplicates SH-214', 'Why not (required)', state='empty',
                       quick=['Not a duplicate', 'Keep it for later', 'I will do it myself'],
                       goes=['the item’s thread', 'the Shop controller (it asked) reads it at its next turn'], send='Send — Declined')
    d2 = reason_dialog('Reject: Deploy shop 2.4.0 to prod', 'Approval · gate deploy · run 01M95K8', 'Deploy shop 2.4.0 to prod', 'Why (required)', 'Not today', 'short',
                       quick=['Wait for the freeze to end', 'Tests are not enough', 'Wrong environment'],
                       goes=['the item’s thread', 'run <span class="mono">01M95K8</span> (waiting in <span class="mono">vibem approve-request</span>): exit 1 with your reason',
                             'a note on <b>SH-220</b>'], send='Send — Reject', danger=True)
    d3 = reason_dialog('Change: Limit memory per run, not per project', 'Agent decision · SH-231', 'Limit memory per run, not per project', 'What should it be instead? (required)',
                       'Per project, with a per-run cap of half the project total. One project must never take a whole node.', 'filled',
                       goes=['the item’s thread', 'a <b>Revisit assumption</b> task (chore, P1) with your text, linked to SH-231'], send='Send — Change')
    d4 = reason_dialog('Request changes: design for VM-929', 'Approval · gate design', 'Review the design for VM-929', 'What should change (required)',
                       'Group heads are too tall on the phone; put the counts on the same line as the name.', 'filled', attach=True,
                       goes=['the design task goes back to <b>ready</b>; your text heads its handoff'], send='Send — Request changes')
    body = (header() + cap('Reason dialog states', 'one component for every negative option: Decline, Reject, Failed, Change, Request changes, Discard')
            + f'<div class="spec2"><div>{cap("Empty · send disabled · quick reasons")}{d1}{cap("Too short · error")}{d2}</div>'
              f'<div>{cap("Agent decision · Change")}{d3}{cap("Design review · with screenshots")}{d4}</div></div>')
    return shell('Dialog · reason states', body)


# ---------------------------------------------------------------- 08 discuss panel
def a08():
    left = header() + toolbar() + f'<div class="igroups">{shop_group(suggest=True, answered_row=False, focus=True)}</div>'
    panel = f'''<aside class="dpanel" aria-label="Discuss with controller">
<header>{ic("bot")}<h2>Discuss</h2>{pill("Shop controller", "blue")}<span class="sp">{btn("", "ghost sm", icon="ext", sq=True, title="Open in the controller tab")}{btn("", "ghost sm", icon="x", sq=True, title="Close (Esc)")}</span></header>
<div class="scope">{ic("link")}<span style="flex:1 1 200px">About this card · the controller sees its context, options and thread</span><span class="mono s11" style="margin-left:auto">claude · opus 5.5</span></div>
<div class="pinned">{tpill("question")} <span class="tx3 s11 mono">SH-214 · 5 h</span><div class="tt">Which webhook signing secret should checkout use in prod?</div>
<div class="o rec"><b>A</b>Vault secret per environment ★</div><div class="o"><b>B</b>One shared secret for all environments</div><div class="o"><b>C</b>Ask me at deploy time</div></div>
<div class="msgs"><div class="sysl">Card sent to the Shop controller · 14:02:11</div>
<div class="msg me"><div class="who"><span class="mono">14:02:30</span><b>you</b></div><div class="body">Why not one shared secret? Rotating one value is simpler.</div></div>
<div class="msg"><div class="who"><b>Shop controller</b><span class="mono">14:02:44</span></div><div class="body">One shared secret means a leaked dev key also verifies prod events, and dev keys end up in logs and test fixtures. deploy.yml already scopes keys per environment (<span class="mono s12">STRIPE_KEY_&lt;ENV&gt;</span>), so A adds no new rotation step: <span class="mono s12">vibem secret rotate</span> rotates each one.</div></div>
<div class="sugg"><div class="h">{ic("bulb")}Suggested answer</div><div class="o">{opt("A", "Vault secret per environment", rec=True)}</div>
<div class="note2">With the note: “Name them STRIPE_WH_&lt;ENV&gt;, like deploy.yml.”</div>
<div class="acts">{btn("Apply A with the note", "primary", icon="check")}{btn("Ignore")}</div></div>
<div class="typing"><i></i><i></i><i></i> Shop controller is typing</div></div>
<div class="composer"><div class="tx">Ask or tell the controller…</div><div class="tb">{btn("", "ghost sm", icon="clip", sq=True, title="Attach")}<span class="sp"><span class="tag">opus 5.5 · low</span><span class="send">{ic("paper")}</span></span></div></div>
<div class="hint">The controller answers the card only when you say so (or Apply) · Enter sends</div>
</aside>'''
    body = f'<div class="withpanel"><div>{left}</div>{panel}</div>'
    return shell('Discuss with controller', body, body_cls='sheet-open')


# ---------------------------------------------------------------- 09/10 bulk
def a09():
    sm = {'q1': 'on', 'q2': 'on', 'b1': 'on', 'g1': 'on', 'o1': 'on', 'g3': 'on', 'b2': 'on', 'g4': 'mix', 'h1': 'on', 'pg': 'mix'}
    menu = ('<div class="menu hide-m" style="right:36px;top:306px">'
            '<div class="lbl">Select</div><a>All visible<span class="n">64</span></a><a>All FYI<span class="n">41</span></a>'
            '<a class="hl">With a recommended option<span class="n">16</span></a><a>Stale<span class="n">6</span></a><hr>'
            '<div class="lbl">By type</div><a>Questions<span class="n">14</span></a><a>Agent decisions<span class="n">30</span></a><a>Health<span class="n">4</span></a><hr>'
            '<a>Clear selection<span class="n">Esc</span></a></div>')
    selbar = (f'<div class="selbar">{cbx("mix")}<b>12 selected</b><span class="tx2">in Shop · 4 groups</span>'
              f'<span class="sp">{btn("Select ▾", "sm")}{btn("Select all in Shop", "sm")}</span></div>')
    page = (header(sel=True) + toolbar() + selbar
            + f'<div class="igroups">{shop_group(sel_map=sm, answered_row=False)}{kb_group(closed=True)}{closed_groups()}</div>')
    bar = (f'<div class="bulkbar"><span class="t"><b>12 selected</b><small>2 questions · 8 agent decisions · 1 health · 1 owner check</small></span>'
           f'<span class="acts">{btn("Accept recommended · 10", "primary", icon="check")}{btn("Acknowledge · 9", "", icon="check")}{btn("Resolve…", "")}'
           f'{btn("Discuss together", "", icon="msg")}{btn("", "ghost", icon="x", sq=True, title="Clear selection (Esc)")}</span></div>')
    page = page.replace('<div class="igroups">', '<div class="igroups">', 1) + bar
    overlay = menu
    return shell('Bulk selection', page, overlay, body_cls='selecting')


def a10():
    page = header(sel=True) + toolbar() + f'<div class="igroups">{shop_group(sel_map={"q1": "on", "q2": "on", "b1": "on", "g1": "on", "o1": "on", "g3": "on", "b2": "on", "g4": "mix", "h1": "on", "pg": "mix"}, answered_row=False)}</div>'
    rows = (
        f'<div class="r"><span class="ty">{tpill("question")}</span><span class="n">2</span><span>→ the recommended option<ul><li>SH-214 webhook secret → <b>A</b> Vault secret per environment</li><li>SH-214 webhook retries → <b>A</b> Exponential backoff</li></ul></span></div>'
        f'<div class="r"><span class="ty">{tpill("assumption")}</span><span class="n">8</span><span>→ OK (confirmed); the tasks keep their assumptions</span></div>'
        f'<div class="r"><span class="ty">{tpill("health")}</span><span class="n">1</span><span>→ Got it; the check stays quiet until it recovers</span></div>'
        f'<div class="r skip"><span class="ty">{tpill("owner_task")}</span><span class="n">1</span><span>skipped: owner checks and gated approvals are never accepted in bulk. Answer it on its card, or <a class="link">dismiss it with a reason</a>.</span></div>')
    d = (f'<div class="dialog" role="dialog" style="max-width:600px"><header><h2>Apply “Accept recommended” to 11 of 12 items?</h2>{btn("", "ghost sm", icon="x", sq=True, title="Close")}</header>'
         f'<div class="body"><div class="bsum">{rows}</div>'
         f'<p class="s12 tx3" style="margin:10px 0 0">Each item is answered and audited on its own, as if you clicked it. Waiting runs continue. Undo works for 10 s.</p></div>'
         f'<footer><span class="left">{kbd("Enter")} applies</span>{btn("Cancel")}{btn("Apply to 11", "primary", icon="check")}</footer></div>')
    res_ok = toast('<b>11 answered</b> · 2 questions, 8 agent decisions, 1 health', 'Undo within 10 s', 40)
    res_part = toast('<b>10 answered, 1 not</b>', 'SH-214 webhook secret: controller:shop answered it meanwhile · <a class="link">Show</a>', 0, red=True, action='Retry')
    overlay = f'<div class="scrim">{d}</div><div class="toasts" style="z-index:41">{res_ok}{res_part}</div>'
    return shell('Bulk confirmation and results', page, overlay, body_cls='selecting')


# ---------------------------------------------------------------- 11/12 phone frames
def pq(extra_cls='pcard', opts=True, sel=''):
    o = (opt('A', 'Vault secret per environment', rec=True) + opt('B', 'One shared secret') + '<a class="addnote">+ 1 more · Add note</a>') if opts else ''
    return card('question', 'Which webhook signing secret should checkout use in prod?', '', o,
                auto('default A · auto in 38 min', True), cls='urgent ' + extra_cls, age='5 h', sel=sel)


def frame(cap_, body, note=''):
    n = f'<div class="fnote">{note}</div>' if note else ''
    return f'<div class="frame"><div class="fcap">{cap_}</div><div class="fbody">{body}</div>{n}</div>'


def swipe(under_cls, under, card_html, shift):
    return (f'<div class="swipe"><div class="under {under_cls}">{under}</div>'
            f'<div style="transform:translateX({shift}px)">{card_html}</div></div>')


def compact(kind, title, meta, cls='pcard', sel=''):
    return card(kind, title, '', '', meta, cls=cls, age='', sel=sel, discuss=False)


def a11():
    rest = frame('1 · At rest', pq() + compact('assumption', 'Store webhook events for 30 days', auto('confirms itself in 1 d 20 h'), 'pcard fyi'),
                 'Swipe right = the recommended option (or Got it / OK); swipe left = the negative option with the reason sheet.')
    r_part = frame('2 · Swipe right, not yet armed',
                   swipe('r', f'{ic("check")}<span>A · Vault secret per env.<small>release to answer</small></span>', pq(opts=False), 120),
                   'Under 40 % of the width: the label shows what will happen; letting go snaps back.')
    r_arm = frame('3 · Swipe right, armed',
                  swipe('r armed', f'{ic("check", "i i18")}<span>Answer A<small>Vault secret per environment</small></span>', pq(opts=False), 200)
                  + swipe('r armed', f'{ic("check", "i i18")}<span>OK</span>', compact('assumption', 'Store webhook events for 30 days', auto('confirms itself in 1 d 20 h'), 'pcard fyi'), 170),
                  'Past 40 %: solid colour + a short vibration; release answers at once.')
    done = frame('4 · Answered, undo',
                 answered('Answered <b>A</b> · Vault secret per env.') + compact('decision', 'Retry failed webhook deliveries with backoff or a fixed interval?', auto('default A · auto in 3 h')) +
                 f'<div style="flex:1"></div><div class="snack"><span class="t">Answered A on SH-214</span><a class="u">UNDO</a></div>',
                 'The row stays in place for 5 s with Undo, then collapses. The snackbar sits above the tab bar.')
    l_arm = frame('5 · Swipe left, armed',
                  swipe('l armed', f'<span style="text-align:right">Decline…<small>asks for a reason</small></span>{ic("x", "i i18")}',
                        compact('request', 'Cancel SH-180? It duplicates SH-214', '<span>Never auto-answers</span>'), -190),
                  'Left = Decline / Reject / Failed / Change. It never answers on its own: it opens the reason sheet.')
    sheet = frame('6 · Reason sheet',
                  '<div style="flex:1;min-height:60px;background:var(--scrim);margin:-10px -10px 0;border-radius:0"></div>'
                  f'<div class="sheet" style="margin:0 -10px -10px"><div class="grab"></div><h3>Decline: Cancel SH-180?</h3>'
                  f'<div class="rd"><label class="l">Why not (required) <span>0 / 20 min</span></label><div class="ta focus" style="min-height:80px"><span class="caret"></span><span class="ph"> What should the run do instead?</span></div>'
                  f'<div class="quick">{chip("Not a duplicate")}{chip("Keep it for later")}</div></div>'
                  f'<div style="display:flex;gap:8px;margin-top:10px">{btn("Cancel")}{btn("Send — Declined", "primary", disabled=True)}</div></div>',
                  'A bottom sheet over the list; the keyboard pushes it up.')
    no_safe = frame('7 · Gated items: no one-swipe approve',
                    swipe('n', f'{ic("arrowr")}<span>Open<small>approve on the card</small></span>',
                          compact('approval', 'Deploy shop 2.4.0 to prod', '<span class="mono s11">gate deploy</span>'), 150)
                    + approval_deploy().replace('class="ic ', 'class="ic pcard '),
                    'Gated approvals and owner checks: right swipe only opens the card, so Approve or Done is always a tap on a button. Left swipe still means Reject… / Failed….')
    body = (header() + cap('Phone swipe actions', '390 px; each frame is one moment of the gesture')
            + f'<div class="frames">{rest}{r_part}{r_arm}{done}{l_arm}{sheet}{no_safe}</div>')
    return shell('Phone · swipe actions', body)


def a12():
    selmode = lambda k, t, m, s, cls='pcard': card(k, t, '', '', m, cls=cls + ' selmode', age='', sel=s, discuss=False)
    lp = frame('1 · Long press starts selection',
               f'<div class="ptop sel">{btn("", "ghost sq", icon="x", title="Cancel selection")}<h1>1 selected</h1><span style="margin-left:auto">{btn("Select ▾", "")}</span></div>'
               + selmode('question', 'Which webhook signing secret should checkout use in prod?', auto('default A · auto in 38 min', True), 'on', 'pcard urgent')
               + selmode('decision', 'Retry failed webhook deliveries with backoff or a fixed interval?', auto('default A · auto in 3 h'), '')
               + selmode('assumption', 'Store webhook events for 30 days', auto('confirms itself in 1 d 20 h'), '', 'pcard fyi'),
               'Long press (350 ms) selects the card and shows checkboxes; taps then toggle. The top bar becomes the selection bar.')
    many = frame('2 · Several selected, action bar',
                 f'<div class="ptop sel">{btn("", "ghost sq", icon="x", title="Cancel selection")}<h1>5 selected</h1><span style="margin-left:auto">{btn("Select ▾", "")}</span></div>'
                 + selmode('question', 'Which webhook signing secret should checkout use in prod?', auto('default A · auto in 38 min', True), 'on', 'pcard urgent')
                 + selmode('decision', 'Retry failed webhook deliveries with backoff or a fixed interval?', auto('default A · auto in 3 h'), 'on')
                 + selmode('assumption', 'Store webhook events for 30 days', auto('confirms itself in 1 d 20 h'), 'on', 'pcard fyi')
                 + selmode('assumption', 'Verify signatures before parsing JSON', auto('confirms itself in 1 d 20 h'), 'on', 'pcard fyi')
                 + selmode('owner_task', 'Check the checkout on a real phone', '<span>excluded from Accept</span>', 'on')
                 + f'<div style="flex:1"></div><div class="pbulk" style="margin:0 -10px -10px"><a>{ic("check", "i i18")}Accept rec. · 4</a><a>{ic("okc", "i i18")}Acknowledge · 2</a><a>{ic("msg", "i i18")}Discuss</a><a>{ic("more", "i i18")}More</a></div>',
                 'The action bar replaces the tab bar while selecting. Counts say how many items each action applies to.')
    sel_menu = frame('3 · Select menu (sheet)',
                     '<div style="flex:1;min-height:40px;background:var(--scrim);margin:-10px -10px 0"></div>'
                     '<div class="sheet" style="margin:0 -10px -10px"><div class="grab"></div><h3>Select</h3>'
                     '<div class="menu" style="position:static;box-shadow:none;border:0;padding:0">'
                     '<a>All in Shop<span class="n">23</span></a><a>All FYI<span class="n">41</span></a><a class="hl">With a recommended option<span class="n">16</span></a>'
                     '<a>Agent decisions<span class="n">30</span></a><a>Stale<span class="n">6</span></a><hr><a>Clear selection</a></div></div>',
                     'Same choices as the desktop Select menu; rows are 44 px.')
    conf = frame('4 · Confirmation sheet',
                 '<div style="flex:1;min-height:40px;background:var(--scrim);margin:-10px -10px 0"></div>'
                 f'<div class="sheet" style="margin:0 -10px -10px"><div class="grab"></div><h3>Accept recommended for 4 of 5?</h3>'
                 f'<div class="bsum"><div class="r"><span class="ty">{tpill("question")}</span><span class="n">2</span><span>→ A, A</span></div>'
                 f'<div class="r"><span class="ty">{tpill("assumption")}</span><span class="n">2</span><span>→ OK</span></div>'
                 f'<div class="r skip"><span class="ty">{tpill("owner_task")}</span><span class="n">1</span><span>skipped: never in bulk</span></div></div>'
                 f'<div style="display:flex;gap:8px;margin-top:10px">{btn("Cancel")}{btn("Apply to 4", "primary", icon="check")}</div></div>',
                 'The confirmation summary as a bottom sheet.')
    disc = frame('5 · Discuss (full-screen sheet)',
                 f'<div class="ptop">{btn("", "ghost sq", icon="back", title="Back to the inbox")}<h1>Discuss</h1>{pill("Shop controller", "blue")}</div>'
                 f'<div class="dpanel" style="border-radius:12px;min-height:0"><div class="pinned" style="margin:10px">{tpill("question")} <span class="tx3 s11 mono">SH-214</span><div class="tt">Which webhook signing secret should checkout use in prod?</div><div class="o rec"><b>A</b>Vault secret per environment ★</div></div>'
                 f'<div class="msgs" style="padding:0 10px 10px"><div class="msg me"><div class="body">Why not one shared secret?</div></div>'
                 f'<div class="msg"><div class="who"><b>Shop controller</b></div><div class="body">A leaked dev key would also verify prod events. deploy.yml already scopes keys per environment.</div></div>'
                 f'<div class="sugg"><div class="h">{ic("bulb")}Suggested answer</div><div class="o">A · Vault secret per environment</div><div class="acts">{btn("Apply A", "primary", icon="check")}{btn("Ignore")}</div></div></div>'
                 f'<div class="composer" style="margin:0 10px 10px"><div class="tx">Ask the controller…</div><div class="tb"><span class="sp"><span class="send" style="width:44px;height:44px">{ic("paper")}</span></span></div></div></div>',
                 'Back returns to the same card in its group; Apply answers and closes the sheet.')
    push = frame('6 · Opened from a notification',
                 f'<div class="ptop">{btn("", "ghost sq", icon="back", title="Back")}<h1>Inbox</h1></div>'
                 + pgroup('Shop', 'green', cnt(9, 14), '', tgroup('SH-214', 'Checkout: Stripe webhooks', ('waiting', 'tx2'), '<span>4 items</span>',
                          q_secret(focus=True, cls='urgent pcard').replace('<div class="ctx">', '<div class="ctx open">'))),
                 'A push or digest link (/inbox?item=…) opens the card’s project and task group, expands the card and rings it once; other groups stay as they were.')
    body = (header() + cap('Phone · selection, sheets, deep links', '390 px')
            + f'<div class="frames">{lp}{many}{sel_menu}{conf}{disc}{push}</div>')
    return shell('Phone · selection and sheets', body)


# ---------------------------------------------------------------- 13 keyboard
def a13():
    page = header() + toolbar() + f'<div class="igroups">{shop_group(focus=True, kb=True, answered_row=False)}</div>'
    page += (f'<div class="keyhint">{ic("kb")}<span>{kbd("j")}{kbd("k")} next / previous</span><span>{kbd("1")}–{kbd("9")} answer</span>'
             f'<span>{kbd("r")} recommended</span><span>{kbd("d")} decline…</span><span>{kbd("e")} acknowledge</span><span>{kbd("x")} select</span>'
             f'<span>{kbd("c")} discuss</span><span>{kbd("u")} undo</span><span style="margin-left:auto">{kbd("?")} all shortcuts</span></div>')

    def kr(label, *keys, alt=None):
        k = ''.join(kbd('/') if x == 'slash' else kbd(x) if x not in ('/', 'then', '–') else f'<i>{x}</i>' for x in keys)
        return f'<div class="kr"><span>{label}</span><span>{k}</span></div>'

    col1 = ('<h3>Move</h3>' + kr('Next / previous card', 'j', '/', 'k') + kr('Next / previous group', 'J', '/', 'K')
            + kr('Expand / collapse the card', 'o') + kr('Collapse / expand the group', 'h', '/', 'l')
            + kr('Collapse all groups', 'Shift', 'h') + kr('Search the inbox', 'slash') + kr('Open the linked task', 't'))
    col2 = ('<h3>Answer</h3>' + kr('Pick option 1–9', '1', '–', '9') + kr('Accept the recommended option', 'r') + kr('Decline / Reject / Failed…', 'd')
            + kr('Approve / Done / Got it / OK', 'a') + kr('Acknowledge (FYI)', 'e') + kr('Add a note first', 'n')
            + kr('Discuss with controller', 'c') + kr('Snooze', 's') + kr('Undo the last answer', 'u'))
    col3 = ('<h3>Select and filter</h3>' + kr('Select the card', 'x') + kr('Select a range', 'Shift', 'x') + kr('Select the whole group', 'Shift', 'g')
            + kr('Clear selection / close', 'Esc') + kr('Needs me / FYI / All', 'g', 'then', 'n') + kr('Bulk: accept recommended', 'Shift', 'r')
            + kr('Bulk: acknowledge', 'Shift', 'e') + kr('This help', '?'))
    d = (f'<div class="dialog" role="dialog" style="max-width:860px"><header><h2>Inbox keyboard shortcuts</h2>{btn("", "ghost sm", icon="x", sq=True, title="Close (Esc)")}</header>'
         f'<div class="body"><div class="keys"><div>{col1}</div><div>{col2}</div><div>{col3}</div></div>'
         f'<p class="s12 tx3" style="margin:12px 0 0">Keys work when no text field has focus. Shortcuts act on the focused card (accent ring) or, with a selection, on the selection (Shift + key). '
         f'Gated approvals and owner checks need {kbd("a")} twice within 2 s, or a click. Phones have no shortcuts; they use swipes.</p></div>'
         f'<footer><span class="left">Shortcuts on/off: Settings › General › Keyboard</span>{btn("Close")}</footer></div>')
    overlay = f'<div class="scrim" style="padding-top:640px">{d}</div>'
    return shell('Keyboard shortcuts', page, overlay)


# ---------------------------------------------------------------- 14 states
def a14():
    sk = lambda w: f'<span class="sk" style="width:{w}"></span>'
    skel = ('<div class="pg"><header class="pgh">' + sk('140px') + sk('90px') + '</header><div style="padding:12px;display:flex;flex-direction:column;gap:8px">'
            + ''.join(f'<div class="skc">{sk("70%")}{sk("45%")}<div style="display:flex;gap:6px">{sk("160px")}{sk("120px")}</div></div>' for _ in range(2)) + '</div></div>')
    empty_all = (f'<div class="card"><div class="empty"><span class="ico">{ic("check")}</span><h3>Agents need nothing from you right now</h3>'
                 f'<span>New questions, approvals and checks show up here as runs ask. 41 FYI items are still open.</span>'
                 f'<span class="acts">{btn("Show FYI · 41")}{btn("Answered today · 18", "ghost")}</span></div></div>')
    empty_zero = (f'<div class="card"><div class="empty"><span class="ico">{ic("check")}</span><h3>Inbox zero</h3>'
                  f'<span>Nothing open in any project. Answered items stay under Answered for 30 days.</span>'
                  f'<span class="acts">{btn("Open Answered", "ghost")}</span></div></div>')
    empty_filter = (f'<div class="card"><div class="empty"><span class="ico" style="background:var(--s3);color:var(--tx3)">{ic("filter")}</span><h3>No items match these filters</h3>'
                    f'<span>Needs me · Owner checks · Sync Music</span><span class="acts">{btn("Clear filters")}</span></div></div>')
    err = (f'<div class="notice red" style="margin:0">{ic("alert")}<span><b>Could not load the inbox.</b> 502 from <span class="mono s12">/api/v1/inbox</span> · the master may be restarting.</span>'
           f'<span class="acts">{btn("Retry", "", icon="refresh")}</span></div>')
    offline = (f'<div class="notice" style="margin:0">{ic("wifi-off")}<span><b>Live updates paused.</b> Answers still send; the list refreshes when the connection is back.</span>'
               f'<span class="acts">{btn("Reconnect")}</span></div>')
    newitems = (f'<div style="display:flex;justify-content:center"><a class="chip on" style="border-color:var(--ac);color:var(--ac)">{ic("down")}3 new items · show</a></div>'
                '<p class="s12 tx3" style="text-align:center;margin:6px 0 0">New items never move cards under the cursor; they wait behind this pill while the pointer or focus is in the list.</p>')
    deep = pgroup('Shop', 'green', cnt(9, 14), '', tgroup('SH-198', 'Mobile checkout layout', ('waiting', 'tx2'), '<span>1 item</span>', owner_check(expanded=True).replace('class="ic ', 'class="ic focus ')))
    deep_closed = f'<p class="s12 tx3" style="margin:6px 2px 0">Deep link <span class="mono s11">/inbox?item=01M95…</span>: the card’s group opens, the card expands and gets the focus ring; filters that would hide it are lifted with a note.</p>'
    hidden_note = f'<div class="filterline" style="margin:8px 0 0">{ic("info")}The item you opened is an owner check; the “FYI” filter was lifted to show it. <a class="link">Restore filter</a></div>'
    answered_view = (f'<div class="itool" style="border:0;margin:0;padding:0">{seg([("Open", 64), ("Answered", 18), ("Expired", 3)], "Answered", "Status")}</div>'
                     + answered('Answered <b>A · Vault secret per environment</b> on SH-214', 'you · 14:05', undo=False)
                     + '<div style="height:6px"></div>' + answered('Approved <b>Deploy shop 2.4.0 to prod</b>', 'you · 13:40', undo=False)
                     + '<div style="height:6px"></div>' + answered('Auto-answered <b>A · Exponential backoff</b>', 'auto · 09:40 · <a class="link">Change answer</a>', undo=False))
    left = (cap('Loading', 'skeleton groups') + skel + cap('Error') + err + cap('Live connection lost') + offline + cap('New items arrived') + newitems
            + cap('Answered / expired (status select)') + answered_view)
    right = (cap('Empty · nothing needs you') + empty_all + cap('Empty · inbox zero') + empty_zero + cap('Empty · filters match nothing') + empty_filter
             + cap('Deep link from a notification') + deep + deep_closed + hidden_note)
    body = header(stale=0) + f'<div class="spec2"><div>{left}</div><div>{right}</div></div>'
    return shell('Page states', body)


ARTBOARDS = {
    '01-list-grouped.html': a01, '02-filters-fyi-stale.html': a02, '03-cards-questions.html': a03,
    '04-cards-approvals-checks.html': a04, '05-cards-fyi.html': a05, '06-dialog-failed.html': a06,
    '07-dialog-reason-states.html': a07, '08-discuss-panel.html': a08, '09-bulk-select.html': a09,
    '10-bulk-confirm.html': a10, '11-phone-swipe.html': a11, '12-phone-select-sheets.html': a12,
    '13-keyboard.html': a13, '14-states.html': a14,
}

if __name__ == '__main__':
    for name, fn in ARTBOARDS.items():
        (OUT / name).write_text(fn())
    print(f'wrote {len(ARTBOARDS)} artboards to {OUT}')
