"""Writes the VM-248 artboards (standalone HTML + artboards.css). Run from anywhere:
python3 docs/design/proposals/VM-248/build.py
Every artboard is responsive: the same file is the 1280 px and the 390 px artboard (screenshots of both)."""
from pathlib import Path

OUT = Path(__file__).resolve().parent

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
    'plug': '<path d="m13 2-2 2.5h3L12 7"/><path d="M10 14v-3M14 14v-3M7 11h10v2a5 5 0 0 1-10 0z"/><path d="M12 18v4"/>',
    'check': '<path d="M20 6 9 17l-5-5"/>',
    'x': '<path d="M18 6 6 18M6 6l12 12"/>',
    'xc': '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6M9 9l6 6"/>',
    'okc': '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
    'dashc': '<circle cx="12" cy="12" r="10"/><path d="M8 12h8"/>',
    'loader': '<path d="M21 12a9 9 0 1 1-6.2-8.6"/>',
    'alert': '<path d="m21.7 18-8-14a2 2 0 0 0-3.4 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3z"/><path d="M12 9v4M12 17h.01"/>',
    'info': '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
    'keyround': '<path d="M2.6 18.4A2 2 0 0 0 2 19.8V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.2a2 2 0 0 0 1.4-.6l.8-.8a6.5 6.5 0 1 0-4-4z"/><circle cx="16.5" cy="7.5" r=".5"/>',
    'eye': '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    'help': '<circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01"/>',
    'trash': '<path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
    'play': '<path d="m6 3 14 9-14 9z"/>',
    'refresh': '<path d="M21 12a9 9 0 0 1-15 6.7L3 16M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5M3 21v-5h5"/>',
    'pause': '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
    'pkg': '<path d="M16.5 9.4 7.5 4.2M21 16V8a2 2 0 0 0-1-1.7l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.7l7 4a2 2 0 0 0 2 0l7-4a2 2 0 0 0 1-1.7z"/><path d="M3.3 7 12 12l8.7-5M12 22V12"/>',
    'ext': '<path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
    'hammer': '<path d="m15 12-8.4 8.4a2.1 2.1 0 1 1-3-3L12 9"/><path d="M17.6 15 22 10.6M20.9 11.7l-1.3-1.3a2.4 2.4 0 0 1-.7-1.7v-.9l-2.5-2.5a5.6 5.6 0 0 0-4-1.6H9l.9.8A6.2 6.2 0 0 1 12 9.1v1.4l2 2h.9a2.4 2.4 0 0 1 1.7.7l1.3 1.3"/>',
}


def ic(name, cls='i', extra=''):
    return f'<svg class="{cls} {extra}" viewBox="0 0 24 24" aria-hidden="true">{P[name]}</svg>'


def pill(text, tone='gray', mono=False):
    return f'<span class="pill p-{tone}{" mono" if mono else ""}">{text}</span>'


def prov(src):
    return f'<span class="prov {"project" if src == "project" else ""}">{src}</span>'


def btn(text, kind='', icon=None, disabled=False, title=None, sq=False):
    cls = 'btn' + (f' {kind}' if kind else '') + (' sq' if sq else '')
    t = f' title="{title}" aria-label="{title}"' if title else ''
    return f'<button class="{cls}"{" disabled" if disabled else ""}{t}>{ic(icon) if icon else ""}{text}</button>'


ON = ' class="on"'
BOARD2 = ' <span class="mono s11 tx3">2</span>'


def seg(options, on, label):
    b = ''.join(f'<button role="radio" aria-checked="{"true" if o == on else "false"}"{ON if o == on else ""}>{o}</button>' for o in options)
    return f'<div class="seg" role="radiogroup" aria-label="{label}">{b}</div>'


# ---------------------------------------------------------------- shell
NAV = [('dash', 'Dashboard', None), ('inbox', 'Inbox', '5'), ('activity', 'Activity', None), ('folder', 'Projects', None),
       ('bot', 'Global controller', None), ('server', 'Nodes', None), ('key', 'Accounts', None), ('jobs', 'Jobs', None),
       ('gear', 'Settings', None)]
GLOBAL_SUB = ['General', 'Security', 'Git', 'Registry', 'Tools', 'Packages', 'MCP', 'Automations', 'Skills',
              'Prompt builder', 'Notifications', 'Preview DNS', 'Secrets', 'API tokens', 'Updates &amp; backups',
              'Diagnostics', 'About']
PROJECT_SUB = ['General', 'MCP', 'Skills', 'Prompts', 'Packages', 'Registry', 'Secrets', 'Danger zone']
PTABS = ['Controller', 'Board', 'Milestones', 'Runs', 'Chats', 'Workbench', 'Containers', 'Memory', 'Repos',
         'Automations', 'Runbooks', 'Settings']


def shell(title, nav_on, body, top_title):
    nav = ''.join(
        f'<a class="{"on" if n == nav_on else ""}">{ic(i, "i i18")}{n}{f"<span class=badge>{b}</span>" if b else ""}</a>'
        for i, n, b in NAV)
    projects = ''.join(
        f'<div class="proj"><span class="dot" style="background:var(--{c})"></span><span>{n}</span><span class="m">{m}</span></div>'
        for n, m, c in [('Sync Music', 'dev', 'green')])
    recent = ''.join(
        f'<div class="proj"><span class="dot" style="background:var(--{c})"></span><span>{n}</span><span class="m">{m}</span></div>'
        for n, m, c in [('Shop', 'dev', 'green'), ('Квартирна бухгалтерія', 'test', 'green'), ('TCL TV cleanup', 'idle', 'gray')])
    tab_on = {'Settings': 'More', 'Projects': 'Projects'}.get(nav_on, nav_on)
    tabs = ''.join(f'<a class="{"on" if t == tab_on else ""}">{ic(i, "i i18")}{t}</a>' for i, t in
                   [('dash', 'Home'), ('inbox', 'Inbox'), ('folder', 'Projects'), ('server', 'Nodes'), ('more', 'More')])
    return f'''<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>VM-248 · {title}</title><link rel="stylesheet" href="artboards.css"></head>
<body><div class="app">
<aside class="side"><div class="logo"><span class="mark">W</span>VibeMachine</div><nav class="nav">{nav}</nav>
<h6>Pinned</h6>{projects}<h6>Recent</h6>{recent}
<div class="foot nav"><a>{ic("info", "i i18")}About <span class="mono tx3 s11">0.4.0</span></a><a>{ic("pause", "i i18")}Collapse</a></div></aside>
<div class="main"><header class="top"><h1>{top_title}</h1><div class="search">{ic("search")}Search…<kbd>Ctrl K</kbd></div><span class="sicon" hidden></span><span class="live">live</span></header>
{body}
</div></div>
<nav class="tabbar">{tabs}</nav>
</body></html>
'''


def subnav(items, on):
    out = ''
    for s in items:
        cls = ('on ' if s == on else '') + ''
        n = '<span class="n">1</span>' if s == 'General' and items is GLOBAL_SUB else ''
        out += f'<a class="{cls.strip()}">{s}{n}</a>'
    return f'<nav class="subnav" aria-label="Settings sections">{out}<hr><a class="hist link">History &amp; undo</a></nav>'


def global_page(title, cards, extra=''):
    body = f'''<div class="content"><div class="settings">{subnav(GLOBAL_SUB, 'Registry')}
<div><div class="ssearch">{ic("search")}Search settings…</div>
<div class="crumb"><b>Settings</b><span>/</span><span>Registry</span></div>
<div class="stack">{cards}</div>{extra}</div></div></div>'''
    return shell(title, 'Settings', body, 'Settings')


def project_header(tab):
    tabs = ''.join(f'<a class="{"on" if t == tab else ""}">{t}{BOARD2 if t == "Board" else ""}</a>' for t in PTABS)
    return f'''<div class="phead"><div class="row"><h2>Shop</h2>{pill("active", "green")}<span class="meta">shop · prio 0 · 2 repos</span>
<span style="margin-left:auto;display:flex;gap:8px" class="hide-m">{btn("Pause", icon="pause")}{btn("Run now", "primary", "play")}</span></div></div>
<nav class="ptabs">{tabs}</nav>'''


def project_page(title, tab, inner):
    return shell(title, 'Projects', project_header(tab) + f'<div class="content">{inner}</div>', 'Shop')


# ---------------------------------------------------------------- building blocks
def sf(label, key, control, badges, hint='', origin='', cls=''):
    o = f'<span class="o">{origin}</span>' if origin else ''
    h = f'<span class="hint">{hint}</span>' if hint else ''
    return f'''<div class="sf {cls}"><div class="lab"><span class="t">{label}{ic("help", "i help")}</span><span class="k">{key}</span>{o}</div>
<div class="ctl">{control}{h}</div><div class="bdg">{badges}</div></div>'''


KIND_HINT = {
    'none': 'Each node keeps the images it builds in its own Docker store (today\'s behaviour).',
    'gitea': 'The container registry of a Gitea instance (Gitea Packages) — the bundled one or your own.',
    'external': 'Any OCI registry: GHCR, Docker Hub, Harbor, a self-hosted registry…',
}


def kind_row(kind, src='global', origin='', extra_badges='', cls=''):
    return sf('Kind', 'registry.kind', seg(['None', 'Gitea', 'External'], kind, 'Registry kind'), extra_badges + prov(src),
              KIND_HINT[kind.lower()], origin, cls)


def secret_box(label, stored=None, missing=False, mode='Paste value', placeholder='Paste the token'):
    if stored:
        users = ' · used by registry' if not missing else ''
        miss = '<span class="red"> · missing from the vault</span>' if missing else ''
        st = f'<span class="stored">{ic("keyround", "i i13")}<span>Stored in vault as <span class="mono tx">{stored}</span>{users}{miss}</span></span>'
        ph = 'Paste a new value to replace it'
        foot = 'Leave empty to keep the stored value.'
    else:
        st = ''
        ph = placeholder
        foot = 'Stored encrypted in the vault for you; only its name is kept here.'
    return f'''<div class="secretbox"><span class="lbl">{seg(["Paste value", "Use existing secret"], mode, label + ": source")}</span>
{st}<span class="secret"><span class="field"><span class="ph">{ph}</span></span>{ic("eye")}</span><span class="tx3 s12">{foot}</span></div>'''


def gitea_rows(src='global', origin='', missing=False, cls=''):
    return (sf('Gitea provider', 'registry.gitea.provider',
               '<span class="select mono">gitea · gitea.example.com</span>',
               prov(src), 'The providers of Settings › Git. Images are pushed to the Packages of this Gitea.', origin, cls)
            + sf('Namespace', 'registry.namespace',
                 '<span class="field mono w-md"><span class="ph">each project\'s repo owner</span></span>',
                 prov('default'),
                 'Empty: the Gitea owner or org of each project\'s repos. Set an org name to keep every image in one place.',
                 origin, cls)
            + sf('Packages token', 'registry.secret',
                 secret_box('Token', 'REGISTRY_GITEA_TOKEN', missing),
                 prov(src),
                 'A Gitea token with the scopes <span class="mono">read:package</span> and <span class="mono">write:package</span>. '
                 'Nodes get it only for a login, never inside a run.', origin, cls))


def naming(example):
    return f'<div class="cb" style="padding-top:0"><span class="namebox">{ic("pkg")}<span>Images are named <b>{example}</b></span></span></div>'


def test_section(state, node='pi-master', ns='vibemachine', user='vibem-registry', host='gitea.example.com'):
    """The Test action and its result (Login → Push → Pull of a 1 KB image through a node)."""
    running = state == 'running'
    nodesel = f'<span class="select">{node} · arm64</span>'
    bar = (f'<div class="bar">{btn("Testing…" if running else "Test", icon="loader" if running else "plug", disabled=running)}'
           f'<span class="what">through node</span>{nodesel}'
           f'<span class="what hide-m">logs in, pushes and pulls a 1 KB test image, then deletes it</span></div>')
    rows = {
        'running': [('ok', 'Login', f'Logged in as <span class="mono">{user}</span>', '0.4 s'),
                    ('run', 'Push', 'Pushing <span class="mono">vibem-registry-test:4c1e</span>…', ''),
                    ('skip', 'Pull', 'Waiting', '')],
        'ok': [('ok', 'Login', f'Logged in as <span class="mono">{user}</span>', '0.4 s'),
               ('ok', 'Push', 'Pushed <span class="mono">vibem-registry-test:4c1e</span> (1 KB)', '1.9 s'),
               ('ok', 'Pull', 'Pulled it back on <span class="mono">pi-master</span>; deleted afterwards', '0.8 s')],
        'login': [('bad', 'Login', '401 Unauthorized: the registry refused the token.<span class="fix">Paste a new token, or check that it is not expired or revoked.</span>', '0.3 s'),
                  ('skip', 'Push', 'Skipped', ''), ('skip', 'Pull', 'Skipped', '')],
        'push': [('ok', 'Login', f'Logged in as <span class="mono">{user}</span>', '0.4 s'),
                 ('bad', 'Push', f'403 Denied: the token cannot write to <span class="mono">{ns}</span>.<span class="fix">Give the token the <span class="mono">write:package</span> scope, or use a namespace the token owner may write to.</span>', '0.6 s'),
                 ('skip', 'Pull', 'Skipped', '')],
        'unreachable': [('bad', 'Login', f'Could not reach <span class="mono">{host}:443</span> from <span class="mono">pi-master</span>: connection timed out.<span class="fix">Check the URL and that this node can reach the registry (DNS, firewall, VPN).</span>', '10 s'),
                        ('skip', 'Push', 'Skipped', ''), ('skip', 'Pull', 'Skipped', '')],
    }[state]
    icons = {'ok': 'okc', 'bad': 'xc', 'run': 'loader', 'skip': 'dashc'}
    steps = ''.join(
        f'<div class="step {k}">{ic(icons[k], "i", "spin" if k == "run" else "")}<span class="nm">{n}</span><span class="msg">{m}</span><span class="d">{d}</span></div>'
        for k, n, m, d in rows)
    verdict = {
        'running': f'{pill("running", "blue")}<span>started 2 s ago</span>',
        'ok': f'{pill("ok", "green")}<span>3.1 s · just now · the registry works for this node</span>',
        'login': f'{pill("login failed", "red")}<span>just now · nothing was pushed</span>',
        'push': f'{pill("push denied", "red")}<span>just now · login works, writing does not</span>',
        'unreachable': f'{pill("unreachable", "red")}<span>just now · nothing was sent</span>',
    }[state]
    return f'<div class="test">{bar}<div class="steps">{steps}</div><div class="verdict">{verdict}</div></div>'


def registry_card(kind, rows, header_state, test='', after=''):
    return f'''<section class="card"><header class="ch"><h2>Container registry</h2><div class="r">{pill("owner-only", "tx3")}{header_state}</div></header>
<div class="cdesc">Where built images live: project run images, environment-deploy images and the node image per architecture.</div>
<div class="rows">{rows}</div>{after}{test}</section>'''


PROJECTS = [
    # name, images, versions, size GB, beyond policy versions
    ('Shop', 3, 6, 2.1, 0), ('Sync Music', 2, 4, 1.6, 0), ('Квартирна бухгалтерія', 2, 4, 1.3, 0),
    ('TCL TV cleanup', 1, 2, 0.6, 0), ('landing-2025 (archived)', 2, 3, 0.9, 3),
]
LONG = PROJECTS[:4] + [
    ('Photo archive indexer', 2, 4, 1.8, 0), ('Home Assistant dashboards', 1, 2, 0.4, 0),
    ('Invoice OCR', 3, 6, 2.6, 0), ('Garden sensors firmware build (ESP32 and the long name of the project)', 1, 2, 0.7, 0),
    ('Recipes', 1, 2, 0.3, 0), ('Сімейний бюджет — довга назва проєкту для перевірки переносу', 2, 4, 1.1, 0),
    ('Telegram bot', 1, 2, 0.5, 0), ('Blog', 2, 3, 0.6, 0), ('Smart plugs', 1, 2, 0.2, 0),
    ('Weather station', 1, 2, 0.3, 0), ('Music tagger', 2, 4, 0.9, 0), ('Backup checker', 1, 2, 0.2, 0),
    ('Kids homework helper', 1, 2, 0.4, 0), ('Car log', 1, 2, 0.2, 0), ('Plant watering', 1, 2, 0.1, 0),
    ('landing-2025 (archived)', 2, 3, 0.9, 3),
]


def usage_table(items, total_shown=None, total=None):
    mx = max(p[3] for p in items)
    rows = ''
    cards = ''
    for n, im, v, gb, beyond in items:
        bp = pill(f"{beyond} beyond policy", "yellow") if beyond else ''
        arch = ' ' + pill('archived', 'tx3') if 'archived' in n else ''
        nm = n.replace(' (archived)', '')
        rows += (f'<tr><td class="nm"><a class="tx" title="{nm}">{nm}</a>{arch}</td><td class="num">{im}</td><td class="num">{v}</td>'
                 f'<td class="num"><span class="mini"><i><b style="width:{gb / mx * 100:.0f}%"></b></i>{gb:.1f} GB</span></td><td>{bp}</td></tr>')
        cards += (f'<div class="it"><div class="l1"><span class="nm">{nm}</span>{arch}{bp}</div>'
                  f'<div class="l2"><span>{im} image{"s" if im != 1 else ""}</span><span>{v} versions</span><span>{gb:.1f} GB</span></div></div>')
    rows += ('<tr><td class="nm"><span class="tx">Node images</span> <span class="tag">platform</span></td><td class="num">1</td><td class="num">2</td>'
             f'<td class="num"><span class="mini"><i><b style="width:{0.8 / mx * 100:.0f}%"></b></i>0.8 GB</span></td><td></td></tr>')
    cards += '<div class="it"><div class="l1"><span class="nm">Node images</span><span class="tag">platform</span></div><div class="l2"><span>1 image</span><span>2 versions</span><span>0.8 GB</span></div></div>'
    more = f'<div class="showall">{btn(f"Show all {total}")}</div>' if total_shown else ''
    return f'''<table class="t collapse"><colgroup><col><col style="width:90px"><col style="width:90px"><col style="width:150px"><col style="width:160px"></colgroup>
<thead><tr><th>Project</th><th class="num">Images</th><th class="num">Versions</th><th class="num">Size</th><th></th></tr></thead><tbody>{rows}</tbody></table>
<div class="cards-m">{cards}</div>{more}'''


def usage_card(items=PROJECTS, last='ok', long=False):
    n = len(items)
    tot_v = sum(p[2] for p in items) + 2
    tot_i = sum(p[1] for p in items) + 1
    tot_gb = sum(p[3] for p in items) + 0.8
    beyond = sum(p[4] for p in items)
    last_line = {
        'ok': f'{pill("succeeded", "green")}<span class="tx2">today 03:30 · deleted 9 versions · freed 2.4 GB · 41 s</span><a class="link s12">Log</a>',
        'failed': f'{pill("failed", "red")}<span class="tx2">today 03:30 · 401 from the registry: the token was refused · nothing deleted</span><a class="link s12">Log</a>',
    }[last]
    return f'''<section class="card"><header class="ch"><h2>Usage and cleanup</h2><div class="r">{btn("Prune…", icon="trash")}</div></header>
<div class="sumline"><span><b>{n}</b> projects · <b>{tot_i}</b> images · <b>{tot_v}</b> versions · <b>{tot_gb:.1f} GB</b></span>
<span class="sp"><span class="tx3" title="Tue, 1 December 2026, 10:12:40">measured 8 min ago</span>{btn("", icon="refresh", sq=True, title="Measure again")}</span></div>
<div class="kv"><span class="k">Cleanup</span><span class="v"><span class="select">Daily at 03:30</span>{prov("default")}</span>
<span class="k">Keeps</span><span class="v tx2">the current and the previous version of every image; older versions are deleted</span>
<span class="k">Last run</span><span class="v">{last_line}{btn("Run now", icon="play")}</span>
{f'<span class="k">Beyond the policy</span><span class="v"><span class="tx2">{beyond} versions of archived projects wait for you — only Prune… deletes them</span></span>' if beyond else ''}</div>
{usage_table(items[:12] + items[-1:] if long else items, long, n + 1)}</section>'''


def node_images_card(amd64='missing'):
    amd = {
        'missing': ('<tr><td><span class="tag">amd64</span></td><td>' + pill('missing', 'yellow') + '</td>'
                    '<td colspan="3" class="tx2 s12">No amd64 node has built it yet: amd64 machines that join pull the GitHub release image instead.</td>'
                    f'<td style="text-align:right">{btn("Build on deck", icon="hammer")}</td></tr>'),
        'ok': ('<tr><td><span class="tag">amd64</span></td><td>' + pill('current', 'green') + '</td><td class="mono s12 tx2">sha256:7be0…41c2</td>'
               '<td class="mono s12 tx2">deck</td><td class="num">431 MB</td><td class="tx3 s12" style="text-align:right">2 d ago</td></tr>'),
    }[amd64]
    amd_card = {
        'missing': ('<div class="it"><div class="l1"><span class="tag">amd64</span>' + pill('missing', 'yellow') + '</div>'
                    '<div class="tx2 s12">No amd64 node has built it yet: amd64 machines that join pull the GitHub release image instead.</div>'
                    f'<div>{btn("Build on deck", icon="hammer")}</div></div>'),
        'ok': '',
    }[amd64]
    return f'''<section class="card"><header class="ch"><h2>Node images</h2><div class="r"><span class="mono">vibemachine:0.4.0</span></div></header>
<div class="cdesc">The <span class="mono">vibemachine</span> image per architecture (one multi-arch tag). Joining and provisioned machines pull theirs from here; each is built natively by a node of that architecture.</div>
<table class="t collapse"><colgroup><col style="width:90px"><col style="width:110px"><col><col style="width:110px"><col style="width:90px"><col style="width:170px"></colgroup>
<thead><tr><th>Arch</th><th>State</th><th>Digest</th><th>Built on</th><th class="num">Size</th><th></th></tr></thead><tbody>
<tr><td><span class="tag">arm64</span></td><td>{pill("current", "green")}</td><td class="mono s12 tx2">sha256:3f9a…d07e</td><td class="mono s12 tx2">pi-master</td><td class="num">412 MB</td><td class="tx3 s12" style="text-align:right" title="Sun, 29 November 2026, 21:04:10">2 d ago</td></tr>
{amd}</tbody></table>
<div class="cards-m"><div class="it"><div class="l1"><span class="tag">arm64</span>{pill("current", "green")}</div><div class="l2"><span>sha256:3f9a…d07e</span><span>pi-master</span><span>412 MB</span><span>2 d ago</span></div></div>{amd_card}</div>
<div class="cfoot">The previous version of each architecture is kept for rollback (cleanup policy).</div></section>'''


# ---------------------------------------------------------------- artboards
def a01_none():
    explain = f'''<div class="explain"><h3>What a registry adds</h3><ul>
<li>A node pulls a project's run image that another node built, instead of building it again.</li>
<li>Machines of another architecture can join: the <span class="mono">vibemachine</span> node image for amd64 / arm64 lives there.</li>
<li>Environment deploys pull the exact image that was tested; images survive a node reinstall.</li></ul>
<p>Without one nothing changes: every node builds and keeps its own images. The bundled Gitea already has a registry — choose Gitea to use it.</p></div>'''
    card = registry_card('None', kind_row('None', 'default'), pill('not used', 'tx3'), after=explain)
    usage = f'''<section class="card"><header class="ch"><h2>Usage and cleanup</h2></header>
<p class="note">Nothing is stored in a registry. Each node's images are listed on the project's Containers tab and on the node's page, where Prune… frees disk.</p></section>'''
    return global_page('Registry · none (default)', card + usage)


def a02_gitea():
    rows = kind_row('Gitea', 'global') + gitea_rows()
    card = registry_card('Gitea', rows, pill('ok', 'green'),
                         test_section('ok'), naming('gitea.example.com/<span class="blue">vibemachine</span>/<span class="blue">shop</span>-run:5f3c2a1'))
    return global_page('Registry · Gitea, tested', card + usage_card() + node_images_card('missing'))


def a03_external():
    rows = (kind_row('External', 'global')
            + sf('Registry URL', 'registry.url', '<span class="field mono w-url">https://ghcr.io</span>', prov('global'),
                 'Host of the OCI registry; https only.')
            + sf('Namespace', 'registry.namespace', '<span class="field mono w-md">vibemachine-hq</span>', prov('global'),
                 'User or organisation the images go under.')
            + sf('Username', 'registry.username', '<span class="field mono w-md">vibem-bot</span>', prov('global'))
            + sf('Password or token', 'registry.secret',
                 secret_box('Password or token', None, placeholder='Paste the token (packages read/write)'),
                 prov('global'), 'For GHCR a token with <span class="mono">write:packages</span>; Docker Hub an access token.'))
    card = registry_card('External', rows, pill('not tested', 'tx3'),
                         test_section('running', user='vibem-bot', host='ghcr.io'), naming('ghcr.io/<span class="blue">vibemachine-hq</span>/<span class="blue">shop</span>-run:5f3c2a1'))
    save = f'<div class="savebar" style="position:static"><span class="t">Save · 5 changes — the registry is used from the next build on</span>{btn("Discard")}{btn("Save", "primary")}</div>'
    return global_page('Registry · external, editing, test running', card, save)


def a04_test_states():
    cap = lambda t, p: f'<div class="cap">{t}{p}</div>'
    def frag(state):
        return f'<section class="card">{test_section(state)}</section>'
    sheet = (f'<p class="tx2" style="margin:0 0 14px">The Test part of the Container registry card in each of its states '
             f'(same kind, same node). The card header pill shows the last result until the settings change.</p>'
             + cap('Running', pill('running', 'blue')) + frag('running')
             + cap('OK', pill('ok', 'green')) + frag('ok')
             + cap('Login failed', pill('login failed', 'red')) + frag('login')
             + cap('Push denied', pill('push denied', 'red')) + frag('push')
             + cap('Unreachable', pill('unreachable', 'red')) + frag('unreachable'))
    return global_page('Registry · Test result states', sheet)


def a05_usage_long():
    card = usage_card(LONG, last='failed', long=True)
    return global_page('Registry · usage, long list, failed cleanup', card)


def a06_prune():
    def chk(on, what, small, size):
        return (f'<div class="chk"><span class="box{" on" if on else ""}">{ic("check") if on else ""}</span>'
                f'<span class="what">{what}<small>{small}</small></span><span class="mono s12 tx2">{size}</span></div>')
    body = (f'<p style="margin:0 0 4px">The cleanup keeps the current and the previous version of every image. '
            f'These go beyond it and need your confirmation:</p>'
            f'<div class="grph"><span>Archived projects</span><span>all versions</span></div>'
            + chk(True, 'landing-2025 · <span class="mono">landing-2025-run</span>', '2 versions · last used 41 d ago', '0.6 GB')
            + chk(True, 'landing-2025 · <span class="mono">landing-2025-env-web</span>', '1 version · environment prod (archived)', '0.3 GB')
            + f'<div class="grph"><span>Previous versions — keep the current only</span><span></span></div>'
            + chk(False, 'Shop · <span class="mono">shop-run</span>', 'previous 4e1b9c0 · rollback target of dev', '0.4 GB')
            + chk(False, 'Shop · <span class="mono">shop-env-web</span>', 'previous 9a02f7d · rollback target of prod', '0.2 GB')
            + chk(False, 'Invoice OCR · <span class="mono">invoice-ocr-run</span>', 'previous 77c3e10', '0.5 GB')
            + chk(False, 'Node images · <span class="mono">vibemachine</span> arm64', 'previous 0.3.9', '0.4 GB')
            + f'<div class="notice red" style="margin:12px 0 0">{ic("alert")}<span>A deleted previous version cannot be a rollback target: '
              f'rolling back rebuilds the image. Versions in use by a running container are never deleted.</span></div>')
    dialog = f'''<div class="scrim"><div class="dialog" role="dialog" aria-label="Prune registry"><header><h2>Prune registry beyond the policy</h2>{ic("x", "i")}</header>
<div class="body">{body}</div><footer><span class="left">3 versions selected · frees ≈ <span class="mono tx">0.9 GB</span> · runs as a job</span>{btn("Cancel")}{btn("Delete 3 versions", "danger", "trash")}</footer></div></div>'''
    return global_page('Registry · prune confirmation', usage_card(), dialog)


def project_settings(inner):
    return project_page('', 'Settings', f'<div class="settings">{subnav(PROJECT_SUB, "Registry")}<div>'
                        f'<div class="ssearch">{ic("search")}Search settings of Shop and the platform…</div>{inner}</div></div>')


def proj_usage(state='ok'):
    return f'''<section class="card"><header class="ch"><h2>This project in the registry</h2><div class="r"><a class="link">Containers tab →</a></div></header>
<div class="sumline" style="border-bottom:0"><span><b>3</b> images · <b>6</b> versions · <b>2.1 GB</b> in <span class="mono">gitea.example.com/vibemachine</span></span></div></section>'''


def a07_project_inherited():
    origin = '<a class="tx3">inherited from platform →</a>'
    rows = kind_row('Gitea', 'global', origin) + gitea_rows('global', origin)
    card = f'''<section class="card"><header class="ch"><h2>Container registry</h2><div class="r">{pill("ok", "green")}{btn("Override for this project")}</div></header>
<div class="cdesc">Shop uses the platform registry. Override it to send this project's images elsewhere; the node image always stays in the platform registry.</div>
<div class="rows">{rows}</div>{test_section("ok")}</section>'''
    p = shell('Project settings · Registry, inherited', 'Projects', project_header('Settings') + f'''<div class="content"><div class="settings">{subnav(PROJECT_SUB, "Registry")}<div>
<div class="ssearch">{ic("search")}Search settings of Shop and the platform…</div><div class="stack">{card}{proj_usage()}</div></div></div></div>''', 'Shop')
    return p


def a08_project_override():
    o = '<span class="blue">overridden here</span>'
    reset = btn('Reset')
    rows = (sf('Kind', 'registry.kind', '<span class="line">' + seg(['None', 'Gitea', 'External'], 'External', 'Registry kind')
               + '<span class="mono s11 tx3 strike hide-m" title="global value">gitea</span></span>',
               prov('project') + reset, KIND_HINT['external'], o)
            + sf('Registry URL', 'registry.url', '<span class="field mono w-url">https://registry.example.com</span>', prov('project') + reset, '', o)
            + sf('Namespace', 'registry.namespace', '<span class="line"><span class="field mono w-md">shop</span><span class="mono s11 tx3 strike hide-m" title="global value">vibemachine</span></span>', prov('project') + reset, '', o)
            + sf('Username', 'registry.username', '<span class="field mono w-md">shop-ci</span>', prov('project') + reset, '', o)
            + sf('Password or token', 'registry.secret', secret_box('Password or token', 'REGISTRY_SHOP_EXTERNAL'), prov('project') + reset, '', o))
    card = f'''<section class="card"><header class="ch"><h2>Container registry</h2><div class="r">{pill("push denied", "red")}{btn("Reset to platform")}</div></header>
<div class="cdesc">Shop overrides the platform registry (Gitea · gitea.example.com). Its images already in the platform registry stay there until the cleanup removes them.</div>
<div class="rows">{rows}</div>{test_section("push", ns="shop", user="shop-ci", host="registry.example.com")}</section>'''
    return shell('Project settings · Registry, overridden', 'Projects', project_header('Settings') + f'''<div class="content"><div class="settings">{subnav(PROJECT_SUB, "Registry")}<div>
<div class="ssearch">{ic("search")}Search settings of Shop and the platform…</div><div class="stack">{card}</div></div></div></div>''', 'Shop')


def a09_project_images():
    groups = [
        ('shop-run', 'run image', [('5f3c2a1', 'current', 'arm64 amd64', '712 MB', 'pi-master', '2 h ago', 'pi-master, deck'),
                                   ('4e1b9c0', 'previous', 'arm64', '705 MB', 'pi-master', '3 d ago', 'pi-master')]),
        ('shop-env-web', 'environment prod', [('9b11e02', 'current', 'arm64', '188 MB', 'pi-master', '1 d ago', 'pi-master'),
                                              ('9a02f7d', 'previous', 'arm64', '186 MB', 'pi-master', '6 d ago', '—')]),
        ('shop-env-api', 'environment dev', [('c0de51a', 'current', 'arm64', '241 MB', 'pi-node-2', '35 min ago', 'pi-node-2'),
                                             ('b7a3f10', 'previous', 'arm64', '240 MB', 'pi-node-2', '1 d ago', '—')]),
    ]
    rows = ''
    cards = ''
    for img, kind, vers in groups:
        rows += f'<tr class="grp"><td colspan="7"><span class="mono tx">{img}</span> &nbsp;<span class="tag">{kind}</span></td></tr>'
        cards += f'<div class="it" style="background:var(--s2)"><div class="l1"><span class="nm mono">{img}</span><span class="tag">{kind}</span></div></div>'
        for tag, st, arch, size, by, when, pulled in vers:
            p = pill(st, 'green' if st == 'current' else 'tx3')
            archs = ' '.join(f'<span class="tag">{a}</span>' for a in arch.split())
            rows += (f'<tr><td class="mono s12">{tag}</td><td>{p}</td><td>{archs}</td><td class="num">{size}</td>'
                     f'<td class="mono s12 tx2">{by}</td><td class="tx3 s12">{when}</td><td class="mono s12 tx2 nm">{pulled}</td></tr>')
            cards += (f'<div class="it"><div class="l1"><span class="mono">{tag}</span>{p}{archs}</div>'
                      f'<div class="l2"><span>{size}</span><span>built on {by} · {when}</span><span>on nodes: {pulled}</span></div></div>')
    reg = f'''<section class="card"><header class="ch"><h2>Registry images</h2><div class="r"><span class="mono">gitea.example.com/vibemachine</span></div></header>
<div class="sumline"><span><b>3</b> images · <b>6</b> versions · <b>2.1 GB</b></span><span class="sp"><span class="tx3">cleanup keeps current + previous</span><a class="link">Registry settings →</a></span></div>
<table class="t collapse"><colgroup><col style="width:110px"><col style="width:100px"><col style="width:130px"><col style="width:90px"><col style="width:110px"><col style="width:110px"><col></colgroup>
<thead><tr><th>Version</th><th>State</th><th>Arch</th><th class="num">Size</th><th>Built on</th><th>Pushed</th><th>Pulled on</th></tr></thead><tbody>{rows}</tbody></table>
<div class="cards-m">{cards}</div></section>'''
    summary = '<div class="tx2" style="margin-bottom:12px">1 running · 3 containers · 4 images (2.9 GB) · 2 volumes</div>'
    local = f'''<section class="card"><header class="ch"><h2>Images on nodes</h2><div class="r"><span class="mono">4</span></div></header>
<table class="t collapse"><colgroup><col><col style="width:110px"><col style="width:90px"><col style="width:110px"><col style="width:66px"></colgroup><thead><tr><th>Image</th><th>Node</th><th class="num">Size</th><th>Last used</th><th></th></tr></thead><tbody>
<tr><td class="mono s12 nm">vibemachine-run:dev → shop-run:5f3c2a1 {pill("current", "green")}</td><td class="mono s12 tx2">pi-master</td><td class="num">712 MB</td><td class="tx3 s12">2 h ago</td><td>{btn("", "danger", "trash", sq=True, title="Delete image", disabled=True)}</td></tr>
<tr><td class="mono s12 nm">vibemachine-run:dev → shop-run:5f3c2a1 <span class="tag">pulled</span></td><td class="mono s12 tx2">deck</td><td class="num">712 MB</td><td class="tx3 s12">5 h ago</td><td>{btn("", "danger", "trash", sq=True, title="Delete image")}</td></tr>
</tbody></table><div class="cards-m"><div class="it"><div class="l1"><span class="nm mono">shop-run:5f3c2a1</span>{pill("current", "green")}</div><div class="l2"><span>pi-master</span><span>712 MB</span><span>2 h ago</span></div></div>
<div class="it"><div class="l1"><span class="nm mono">shop-run:5f3c2a1</span><span class="tag">pulled</span></div><div class="l2"><span>deck</span><span>712 MB</span><span>5 h ago</span></div></div></div>
<div class="cfoot">The containers table and Volumes stay as they are today (above and below).</div></section>'''
    return project_page('Project Containers · registry images', 'Containers', summary + f'<div class="stack">{reg}{local}</div>')


def a10_loading_error():
    sk = lambda w: f'<span class="sk" style="width:{w}"></span>'
    loading = f'''<section class="card" aria-busy="true"><header class="ch"><h2>Container registry</h2><div class="r">{pill("owner-only", "tx3")}</div></header>
<div class="rows">{''.join(f'<div class="sf"><div class="lab" style="gap:6px">{sk("90px")}{sk("120px")}</div><div class="ctl">{sk(w)}</div><div class="bdg">{sk("48px")}</div></div>' for w in ["200px", "260px", "260px", "370px"])}</div></section>'''
    error = f'''<section class="card"><header class="ch"><h2>Usage and cleanup</h2><div class="r">{btn("Prune…", icon="trash", disabled=True)}</div></header>
<div class="notice red">{ic("alert")}<span><b>Could not measure the usage.</b> <span class="tx2">gitea.example.com answered 502 Bad Gateway at 10:12.</span></span><span class="acts">{btn("Retry", icon="refresh")}</span></div>
<div class="sumline dim"><span><b>5</b> projects · <b>12</b> images · <b>21</b> versions · <b>7.3 GB</b> <span class="tx3">— last known, 3 h ago</span></span></div>
<div class="kv"><span class="k">Last run</span><span class="v">{pill("succeeded", "green")}<span class="tx2">today 03:30 · deleted 9 versions · freed 2.4 GB</span></span></div></section>'''
    return global_page('Registry · loading and error', '<div class="cap">Loading</div>' + loading + '<div class="cap">Error with last known values</div>' + error)


def a11_credentials_missing():
    notice = (f'<div class="notice red">{ic("alert")}<span><b>Credentials missing.</b> <span class="tx2">The vault has no secret '
              f'<span class="mono tx">REGISTRY_GITEA_TOKEN</span> (deleted 2 h ago). Nodes cannot push or pull: builds stay on the node that made them, '
              f'and amd64 machines cannot join from the registry.</span></span></div>')
    rows = kind_row('Gitea', 'global') + gitea_rows(missing=True)
    card = registry_card('Gitea', rows, pill('credentials missing', 'red'),
                         f'<div class="test"><div class="bar">{btn("Test", icon="plug", disabled=True)}<span class="what">Paste a token first.</span></div></div>', notice)
    return global_page('Registry · credentials missing', card)


BOARDS = [
    ('01-registry-none', a01_none), ('02-registry-gitea', a02_gitea), ('03-registry-external', a03_external),
    ('04-test-states', a04_test_states), ('05-usage-long', a05_usage_long), ('06-prune-confirm', a06_prune),
    ('07-project-inherited', a07_project_inherited), ('08-project-override', a08_project_override),
    ('09-project-images', a09_project_images), ('10-loading-error', a10_loading_error),
    ('11-credentials-missing', a11_credentials_missing),
]

if __name__ == '__main__':
    for name, fn in BOARDS:
        (OUT / f'{name}.html').write_text(fn(), encoding='utf-8')
    print('\n'.join(n for n, _ in BOARDS))
