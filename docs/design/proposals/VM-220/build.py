"""Writes the VM-220 artboards (standalone HTML + artboards.css). Run from anywhere:
python3 docs/design/proposals/VM-220/build.py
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
    'gear': '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/>',
    'search': '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
    'more': '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
    'back': '<path d="m15 18-6-6 6-6"/>',
    'alert': '<path d="m21.7 18-8-14a2 2 0 0 0-3.4 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3z"/><path d="M12 9v4M12 17h.01"/>',
    'info': '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
    'okc': '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
    'xc': '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6M9 9l6 6"/>',
    'pause': '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
    'stop': '<rect x="5" y="5" width="14" height="14" rx="2"/>',
    'play': '<path d="m6 3 14 9-14 9z"/>',
    'stetho': '<path d="M4.8 2.3A.3.3 0 1 0 5 2H4a2 2 0 0 0-2 2v5a6 6 0 0 0 6 6 6 6 0 0 0 6-6V4a2 2 0 0 0-2-2h-1a.2.2 0 1 0 .3.3"/><path d="M8 15v1a6 6 0 0 0 6 6 6 6 0 0 0 6-6v-4"/><circle cx="20" cy="10" r="2"/>',
    'more-v': '<circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/>',
    'cpu': '<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3"/>',
    'gpu': '<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="8" cy="12" r="2.5"/><circle cx="16" cy="12" r="2.5"/>',
    'usb': '<path d="M10 7h4M12 2v14M8 12l4 4 4-4M12 16v6"/>',
    'pencil': '<path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z"/>',
    'refresh': '<path d="M21 12a9 9 0 0 1-15 6.7L3 16M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M21 3v5h-5M3 21v-5h5"/>',
    'wifioff': '<path d="M2 2l20 20M8.5 16.5a5 5 0 0 1 7 0M2 8.8a15 15 0 0 1 4.2-2.7M10.7 5.1A15 15 0 0 1 22 8.8M5 12.9a10 10 0 0 1 5.2-2.8M19 12.9a10 10 0 0 0-2-1.5M12 20h.01"/>',
    'ban': '<circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/>',
    'loader': '<path d="M21 12a9 9 0 1 1-6.2-8.6"/>',
    'terminal': '<path d="m4 17 6-6-6-6M12 19h8"/>',
}


def ic(name, cls='i', extra=''):
    return f'<svg class="{cls} {extra}" viewBox="0 0 24 24" aria-hidden="true">{P[name]}</svg>'


def pill(text, tone='gray', mono=False):
    return f'<span class="pill p-{tone}{" mono" if mono else ""}">{text}</span>'


def prov(src):
    return f'<span class="prov {src}">{src}</span>'


def btn(text, kind='', icon=None, disabled=False, title=None, sq=False):
    cls = 'btn' + (f' {kind}' if kind else '') + (' sq' if sq else '')
    t = f' title="{title}" aria-label="{title}"' if title else ''
    return f'<button class="{cls}"{" disabled" if disabled else ""}{t}>{ic(icon) if icon else ""}{text}</button>'


def card(title, body, right='', desc=''):
    d = f'<div class="cdesc">{desc}</div>' if desc else ''
    return f'<section class="card"><div class="ch"><h2>{title}</h2><div class="r">{right}</div></div>{d}{body}</section>'


# ---------------------------------------------------------------- shell
NAV = [('dash', 'Dashboard', None), ('inbox', 'Inbox', '5'), ('activity', 'Activity', None), ('folder', 'Projects', None),
       ('bot', 'Global controller', None), ('server', 'Nodes', None), ('key', 'Accounts', None), ('jobs', 'Jobs', None),
       ('gear', 'Settings', None)]


def shell(title, body):
    nav = ''.join(
        f'<a class="{"on" if n == "Nodes" else ""}">{ic(i, "i i18")}{n}{f"<span class=badge>{b}</span>" if b else ""}</a>'
        for i, n, b in NAV)
    recent = ''.join(
        f'<div class="proj"><span class="dot" style="background:var(--{c})"></span><span>{n}</span><span class="m">{m}</span></div>'
        for n, m, c in [('Shop', 'dev', 'green'), ('Квартирна бухгалтерія', 'test', 'green'), ('TCL TV cleanup', 'idle', 'gray')])
    tabs = ''.join(f'<a class="{"on" if t == "Nodes" else ""}">{ic(i, "i i18")}{t}</a>' for i, t in
                   [('dash', 'Home'), ('inbox', 'Inbox'), ('folder', 'Projects'), ('server', 'Nodes'), ('more', 'More')])
    return f'''<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>VM-220 · {title}</title><link rel="stylesheet" href="artboards.css"></head>
<body><div class="app">
<aside class="side"><div class="logo"><span class="mark">W</span>VibeMachine</div><nav class="nav">{nav}</nav>
<h6>Recent</h6>{recent}
<div class="foot nav"><a>{ic("info", "i i18")}About <span class="mono tx3 s11">0.4.0</span></a><a>{ic("pause", "i i18")}Collapse</a></div></aside>
<div class="main"><header class="top"><h1>Nodes</h1><div class="search">{ic("search")}Search…<kbd>Ctrl K</kbd></div><span class="sicon" hidden></span><span class="live">live</span></header>
{body}
</div></div>
<nav class="tabbar">{tabs}</nav>
</body></html>
'''


# ---------------------------------------------------------------- nodes
GPU_BOX = dict(name='gpu-box', status=('ready', 'green'), arch='amd64', cores='16 cores', ram='62.6 GB', gpu='RTX 4070 · 12 GB',
               runtimes=['docker', 'host'], version='0.4.0', proto='31', beat='heartbeat 4 s ago', run_user='vibem (1001)',
               runs=3, devices=4, warn_overview=True)
PI = dict(name='pi5-master', status=('ready', 'green'), arch='arm64', cores='4 cores', ram='7.9 GB', gpu=None,
          runtimes=['docker'], version='0.4.0', proto='31', beat='heartbeat 2 s ago', run_user='vibem (1001)', runs=2,
          devices=2, warn_overview=False)

TABS = ['Overview', 'Resources', 'Runs', 'Devices &amp; GPUs', 'Terminals', 'Settings', 'System']


def header(n, on, acts=None, status=None):
    st, tone = status or n['status']
    gpu_fact = f'<b>{n["gpu"]}</b>' if n['gpu'] else '<span class="tx3">no GPU</span>'
    facts = [
        f'<span class="f">{ic("cpu")}<b>{n["arch"]}</b> · {n["cores"]}</span>',
        f'<span class="f">RAM <b>{n["ram"]}</b></span>',
        f'<span class="f">{ic("gpu")}{gpu_fact}</span>',
        '<span class="sep"></span>',
        '<span class="f">runtimes ' + ' '.join(f'<span class="tag">{r}</span>' for r in n['runtimes']) + '</span>',
        f'<span class="f">runs as <span class="tag">{n["run_user"]}</span></span>',
        '<span class="sep"></span>',
        f'<span class="f">vibem <b>{n["version"]}</b> · proto {n["proto"]}</span>',
        f'<span class="f tx3">{n["beat"]}</span>',
    ]
    if acts is None:
        acts = btn('Diagnose', icon='stetho') + btn('Cordon', icon='pause') + btn('Drain…', icon='stop') + btn('', icon='more-v', sq=True, title='More: rename, remove node')
    counts = {'Runs': n['runs'], 'Devices &amp; GPUs': n['devices']}
    warn = '<span class="warn" title="3 updates pending"></span>'

    def tab(t):
        cnt = f'<span class="cnt">{counts[t]}</span>' if t in counts else ''
        w = warn if t == 'Overview' and n.get('warn_overview') else ''
        return f'<a class="{"on" if t == on else ""}">{t}{cnt}{w}</a>'
    tabs = ''.join(tab(t) for t in TABS)
    return f'''<div class="nhead"><a class="back">{ic("back")}Nodes</a>
<div class="row1"><span class="statusdot" style="--c:var(--{tone})"></span><h2>{n["name"]}</h2>{pill(st, tone)}<div class="acts">{acts}</div></div>
<div class="facts">{"".join(facts)}</div></div>
<nav class="ptabs" aria-label="Node sections">{tabs}</nav>'''


def page(title, n, on, body, banner='', acts=None, status=None):
    return shell(title, header(n, on, acts, status) + banner + f'<div class="content">{body}</div>')


def meters(rows):
    out = ''
    for label, pct, val, tone in rows:
        out += (f'<span class="ml">{label}</span><div class="bar"><b style="width:{pct}%;--c:var(--{tone})"></b></div>'
                f'<span class="mv">{val}</span>')
    return f'<div class="meters">{out}</div>'


def lrow(name, right, sub='', pills='', submono=False):
    cls = 'sub mono' if submono else 'sub'
    subdiv = f'<div class="{cls}">{sub}</div>' if sub else ''
    return f'<div class="lrow"><div class="a"><span class="nm">{name}</span>{pills}</div><div class="b">{right}</div>{subdiv}</div>'


RUNS = [
    ('Shop', 'dev', 'running', 'blue', '1.6 / 4 CPU · 2.1 / 8 GB', 'VM-212 · claude-opus-5-5 · 42 min'),
    ('Квартирна бухгалтерія — облік комунальних платежів і лічильників', 'test', 'running', 'blue', '0.9 / 4 CPU · 1.4 / 8 GB', 'review queue · codex · 18 min'),
    ('Global controller', 'controller', 'idle', 'gray', '0.0 / 1 CPU · 0.3 / 2 GB', 'chat · claude-sonnet-5-5 · 3 h'),
]


def runs_card(runs=RUNS, title='Active runs'):
    body = ''.join(lrow(p, use, sub, pill(m, 'tx2', True) + pill(s, t), True) for p, m, s, t, use, sub in runs)
    return card(title, body or '<div class="empty"><b>No runs on this node</b>New runs start here when it is ready and fits them.</div>',
                f'<span class="mono">{len(runs)}</span><a class="link">All runs →</a>')


def tiles(items):
    out = ''
    for lab, val, sub, cls in items:
        out += f'<div class="tile {cls}"><span class="l">{lab}</span><span class="v">{val}</span><span class="s">{sub}</span></div>'
    return f'<div class="tiles">{out}</div>'


# ---------------------------------------------------------------- 01 overview
def overview(n=GPU_BOX):
    t = tiles([
        ('Health', '<span class="green">ok</span>', 'self-test 12 min ago · 9 checks', ''),
        ('Load', '6.2 <small>/ 16</small>', '39 % CPU · 52 °C', ''),
        ('Runs', '3 <small>/ 6</small>', '2 dev/test · 1 controller', ''),
        ('Updates', '<span class="yellow">3</span>', '1 security · no reboot', 'warn'),
    ])
    live = card('Live', meters([
        ('CPU', 39, '39 % <small>· 6.2 load</small>', 'teal'),
        ('RAM', 46, '28.9 <small>/ 62.6 GB</small>', 'teal'),
        ('Disk', 58, '540 <small>/ 931 GB</small>', 'teal'),
        ('GPU', 71, '8.5 <small>/ 12 GB VRAM</small>', 'teal'),
        ('Temp', 52, '52 <small>°C · limit 80</small>', 'green'),
    ]), '<span class="mono">just now</span>')
    upd = card('Pending updates', ''.join([
        lrow('openssl', '3.0.14 → 3.0.15', pills=pill('security', 'red')),
        lrow('docker-ce', '28.4.0 → 28.5.1'),
        lrow('linux-image-amd64', '6.12.48 → 6.12.57', sub='kernel: takes effect after a reboot'),
    ]), pill('apt', 'tx2', True), desc='Checked 2 h ago (read-only, every 6 h). Ask the global controller to apply them: you approve the exact commands.')
    checks = card('Self-test', ''.join([
        lrow('Container runtime', 'ok', pills=''),
        lrow('Clock skew', '12 ms'),
        lrow('Disk budget', '58 %'),
    ]), btn('Run now', icon='refresh'), )
    side = '<div class="col">' + checks + card('Placement', '<div class="sysgrid"><span class="k">labels</span><span class="v">gpu=yes · speed=fast</span><span class="k">taints</span><span class="v">—</span><span class="k">work windows</span><span class="v">always</span><span class="k">preferred</span><span class="v">shop</span></div>', '<a class="link">Settings →</a>') + '</div>'
    return t + '<div style="height:16px"></div><div class="grid2"><div class="col">' + live + runs_card() + upd + '</div>' + side + '</div>'


# ---------------------------------------------------------------- 02 resources
def res_table():
    def row(name, pct_req, pct_used, total, reserve, alloc, req, used, max_, edit=False):
        cells = [total, reserve, alloc, req, used, max_]
        tds = ''.join(f'<td class="num{" on" if i == 2 else ""}{" edit" if edit and i == 1 else ""}">{c}</td>' for i, c in enumerate(cells))
        return (f'<tr><td class="nm2"><b>{name}</b><div class="bar rbar"><i style="left:0;width:{pct_req}%"></i>'
                f'<b style="width:{pct_used}%;--c:var(--teal);opacity:.9"></b><u style="left:{100 - 10}%"></u></div></td>{tds}</tr>')
    head = ''.join(f'<th class="num">{h}</th>' for h in ['Total', 'Reserve', 'Allocatable', 'Requested', 'Used', 'Per-run max'])
    body = (row('CPU', 22, 39, '16', '2', '14', '3.1', '6.2', '8')
            + row('Memory', 18, 46, '62.6 GB', '4.0 GB', '58.6 GB', '10.5 GB', '28.9 GB', '16 GB')
            + row('Disk', 12, 58, '931 GB', '50 GB', '881 GB', '104 GB', '540 GB', '200 GB')
            + row('PIDs', 4, 9, '—', '—', '8192', '1536', '702', '4096')
            + row('GPU', 50, 71, '1', '0', '1', '1', '1', '1'))
    table = f'<table class="t res"><colgroup><col style="width:180px"></colgroup><thead><tr><th>Resource</th>{head}</tr></thead><tbody>{body}</tbody></table>'
    phone = '<div class="cards-m">' + ''.join(
        f'<div class="it"><div class="l1"><span class="nm">{n}</span></div><div class="bar"><i style="left:0;width:{a}%"></i><b style="width:{b}%;--c:var(--teal)"></b></div><div class="l2"><span>alloc {c}</span><span>req {d}</span><span>used {e}</span><span>max {f}</span></div></div>'
        for n, a, b, c, d, e, f in [('CPU', 22, 39, '14', '3.1', '6.2', '8'), ('Memory', 18, 46, '58.6 GB', '10.5 GB', '28.9 GB', '16 GB'),
                                     ('Disk', 12, 58, '881 GB', '104 GB', '540 GB', '200 GB'), ('PIDs', 4, 9, '8192', '1536', '702', '4096'),
                                     ('GPU', 50, 71, '1', '1', '1', '1')]) + '</div>'
    legend = '<span class="legend"><span><i style="background:color-mix(in srgb,var(--ac) 55%,transparent)"></i>requested</span><span><i style="background:var(--teal)"></i>used</span><span><i style="background:var(--tx2);width:2px"></i>allocatable</span></span>'
    table = table.replace('<table class="t res"', '<table class="t res collapse"')
    return card('Capacity', f'<div class="hide-m">{table}</div>{phone}', legend,
                desc='Allocatable = total − reserve: what runs may request together. Reserve: memory adaptive (768 MB + 10 % of RAM, at most 4 GB). The Reserve and Per-run max cells are edited in Settings › Capacity &amp; reserve.')


def resources():
    sessions = card('Runs on this node', ''.join(
        lrow(p, use, f'requests 1 CPU · 2 GB · limits {lim}', pill(m, 'tx2', True), True)
        for p, m, use, lim in [('Shop', 'dev', '1.6 CPU · 2.1 GB', '4 CPU · 8 GB'),
                               ('Квартирна бухгалтерія — облік комунальних платежів і лічильників', 'test', '0.9 CPU · 1.4 GB', '4 CPU · 8 GB'),
                               ('Global controller', 'controller', '0.0 CPU · 0.3 GB', '1 CPU · 2 GB')]), '<span class="mono">3</span>')
    disk = card('Disk', meters([('Images', 31, '168 <small>/ 300 GB budget</small>', 'teal'), ('Caches', 22, '44 <small>/ 200 GB</small>', 'teal'),
                                ('Workspc', 9, '81 <small>GB</small>', 'teal'), ('Host', 58, '540 <small>/ 931 GB</small>', 'teal')]),
                btn('Free disk…', icon='refresh'), desc='GC starts at 90 % of the budget and stops at 80 %; no new runs while the host has less than 10 % free.')
    gpu = card('GPUs', '<table class="t collapse"><colgroup><col style="width:40%"></colgroup><thead><tr><th>GPU</th><th class="num">VRAM</th><th class="num">Used</th><th class="num">Driver</th><th class="num">Share</th></tr></thead><tbody><tr><td class="nm">NVIDIA GeForce RTX 4070 <span class="tag">0</span></td><td class="num">12 GB</td><td class="num">8.5 GB</td><td class="num">580.95</td><td class="num">exclusive</td></tr></tbody></table><div class="cards-m"><div class="it"><div class="l1"><span class="nm">NVIDIA GeForce RTX 4070</span></div><div class="l2"><span>12 GB</span><span>used 8.5</span><span>580.95</span><span>exclusive</span></div></div></div>',
               '', desc='VRAM is not enforced by Docker: a run with the GPU can use all of it.')
    return '<div class="col">' + res_table() + '<div class="grid2"><div class="col">' + sessions + gpu + '</div><div class="col">' + disk + '</div></div></div>'


# ---------------------------------------------------------------- 03 runs
def runs():
    recent = [
        ('Shop', 'dev', 'succeeded', 'green', '38 min', 'VM-208 · 2 commits'),
        ('Sync Music', 'test', 'failed', 'red', '12 min', 'gate: 2 e2e tests failed'),
        ('Shop', 'merge', 'succeeded', 'green', '4 min', 'merged 3 branches'),
        ('TCL TV cleanup', 'chat', 'stopped', 'gray', '1 h 12 min', 'stopped by owner'),
        ('Квартирна бухгалтерія — облік комунальних платежів і лічильників', 'dev', 'limited', 'yellow', '51 min', 'codex 5 h limit · continues 14:20'),
    ]
    rec = card('Recent runs on this node', ''.join(lrow(p, d, sub, pill(m, 'tx2', True) + pill(s, t)) for p, m, s, t, d, sub in recent),
               '<span class="mono">last 24 h · 17</span><a class="link">All →</a>')
    return '<div class="col">' + runs_card() + rec + '</div>'


# ---------------------------------------------------------------- 04 devices
def devices(gpu=True):
    rows = []
    if gpu:
        rows.append(lrow('NVIDIA GeForce RTX 4070', btn('Settings…'), 'gpu · 0000:01:00.0 · 12 GB · driver 580.95 · nvidia-container-toolkit 1.17', pill('exposed', 'green') + pill('all projects', 'tx2'), True))
    rows += [
        lrow('backup stick', btn('Settings…'), 'block · SanDisk Cruzer Blade (30 GB) · /dev/sda · read-only', pill('exposed', 'green') + pill('Shop', 'tx2'), True),
        lrow('esp32', btn('Settings…'), 'serial · CP2102 USB UART · /dev/ttyUSB0 · exclusive · in use by run 01M8T5…', pill('exposed', 'green') + pill('locked', 'yellow'), True),
        lrow('FTDI FT232R USB UART', btn('Settings…'), 'serial · 0403:6001 · port 1-2', pill('unplugged', 'gray') + pill('not exposed', 'tx3'), True),
    ]
    body = ''.join(rows)
    note = '' if gpu else '<div class="empty"><b>No GPU on this node</b>The node found no NVIDIA, AMD or Intel GPU it can pass into runs (the Pi\'s VideoCore is not one). Runs that require <span class="mono">gpu=yes</span> go to other nodes.</div>'
    return ('<div class="col">' + card('Devices', body, f'<span class="mono">{len(rows)}</span>',
                                       desc='New devices are never exposed. A device reaches only the projects you allow; tasks request it by label (<span class="mono">requirements.devices</span>) and wait until it is plugged in.')
            + (card('GPUs', note) if not gpu else '') + '</div>')


# ---------------------------------------------------------------- 05 settings
SECTIONS = [
    ('Capacity &amp; reserve', 'cap', [
        ('Reserve memory', 'reserve.memory_mb', 'Kept for the host, master and node; never given to runs.', '4096 MB', 'adaptive: 4096 MB', 'detected', True, '6144'),
        ('Reserve CPUs', 'reserve.cpus', 'Kept for the host, master and node.', '2', '2 CPUs', 'node', False, None),
        ('Reserve disk', 'reserve.disk_gb', 'Kept free on the data disk.', '50 GB', '50 GB', 'default', False, None),
        ('Allocatable memory', 'allocatable.memory_mb', 'What all runs on this node may request together. Empty = total − reserve.', '—', '58.6 GB', 'detected', False, None),
    ]),
    ('Per-run limits', 'run', [
        ('Per-run max memory', 'per_run_max.memory_mb', 'Ceiling of one run; a project limit above it is capped (noted in the run log).', '16384 MB', '16 GB', 'node', True, '24576'),
        ('Per-run max CPUs', 'per_run_max.cpus', 'Ceiling of one run.', '8', '8 CPUs', 'node', False, None),
        ('Swap per run', 'runs.swap_mb', 'Swap a run may use on top of its memory limit; 0 = a run over its limit is OOM-killed.', '0 MB', '0 MB', 'default', False, None),
        ('memory.high', 'runs.memory_high_pct', 'The kernel reclaims a run\'s memory above this share of its limit.', '95 %', '95 %', 'default', False, None),
    ]),
    ('Concurrency', 'conc', [
        ('Max runs', 'max_runs', 'Work runs (dev, test, merge) the scheduler starts at once here.', '6', '6', 'node', False, None),
        ('Max per mode', 'max_runs_per_mode.*', 'dev 3 · test 2 · merge 1 · controller — · chat — · terminal — · research —', 'edit…', '3 modes limited', 'node', False, None),
    ]),
    ('Placement', 'place', [
        ('Labels', 'labels', 'key=value labels runs can require or prefer.', 'gpu=yes · speed=fast', '2 labels', 'node', False, None),
        ('Taints', 'taints', 'Keep runs away unless they require the key.', '—', 'none', 'default', False, None),
        ('Work windows', 'work_windows', 'Work runs only inside these windows (owner time zone).', 'always', 'always', 'default', False, None),
        ('Preferred projects', 'preferred_projects', '+8 in placement for these projects.', 'shop', '1 project', 'node', False, None),
    ]),
    ('Runtime &amp; isolation', 'rt', [
        ('Allowed runtimes', 'runtime.allowed_runtimes', 'Docker and/or host (systemd units) runs.', 'docker, host', 'both', 'node', False, None),
        ('Full machine access', 'runtime.allow_full_access', 'Runs with root on the machine may be placed here.', 'off', 'off', 'default', False, None),
        ('Docker in runs', 'runtime.docker_in_run', 'A filtered Docker socket for test stacks.', 'on', 'on · 2048 MB', 'node', False, None),
        ('Network ceiling', 'runtime.network_ceiling', 'The widest network policy a run gets here.', 'full', 'full', 'default', False, None),
        ('GPU passthrough', 'runtime.gpus', 'Pass the GPU into runs that require it.', 'on', 'on', 'node', False, None),
    ]),
    ('Disk &amp; cleanup', 'disk', [
        ('GC threshold', 'disk.gc_threshold_pct', 'Disk GC starts above this share of the disk budget.', '90 %', '90 %', 'default', False, None),
        ('Host free floor', 'disk.host_floor_pct', 'No new runs while the host filesystem has less free space.', '10 %', '10 %', 'default', False, None),
        ('Image budget', 'disk.images_budget_gb', 'Run and project images above it count as disk pressure.', '300 GB', '300 GB', 'node', False, None),
    ]),
    ('Health &amp; thermal', 'health', [
        ('Min free RAM', 'min_free_ram_mb', 'No new runs while the node reports less free RAM.', '1024 MB', '1024 MB', 'default', False, None),
        ('Max temperature', 'max_temp_c', 'At or above it the thermal policy applies; it ends 5 °C below.', '80 °C', '80 °C', 'default', False, None),
        ('Thermal policy', 'thermal_policy', 'throttle: new runs wait and running ones get half their CPU; off ignores it.', 'throttle', 'throttle', 'default', False, None),
    ]),
    ('Maintenance', 'maint', [
        ('Update check', 'maintenance.update_check', 'Read-only check of OS updates every 6 h; reported in the inbox.', 'on', 'on', 'default', False, None),
    ]),
]


def srow(t, k, d, val, eff, src, wide, new):
    is_toggle = val in ('on', 'off')
    if is_toggle:
        control = f'<span class="sw{" on" if val == "on" else ""}" role="switch" aria-checked="{"true" if val == "on" else "false"}" aria-label="{t}"></span>'
    elif new:
        control = f'<span class="field dirty">{new}</span>'
    else:
        control = f'<span class="field{" wide" if len(val) > 12 else ""}">{val}</span>'
    effline = f'<span class="e">{eff}</span>' if not new else f'<span class="e"><span class="strike tx3">{eff}</span> → <span class="ac">{int(new) // 1024} GB</span></span>'
    badge = prov('changed' if new else src) if new else prov(src)
    return (f'<div class="srow{" changed" if new else ""}"><div class="lab"><span class="t">{t}</span><span class="k">{k}</span><div class="d">{d}</div></div>'
            f'<div class="val">{control}</div><div class="eff">{effline}<span>{badge}</span></div></div>')


def settings():
    index = ''.join(f'<a class="{"on" if i == 0 else ""}">{name}<span class="n">{len(rows)}</span></a>' for i, (name, _, rows) in enumerate(SECTIONS))
    index += '<hr><a>Mounts &amp; env<span class="n">3</span></a><a class="link">History &amp; undo</a>'
    sections = ''
    for name, sid, rows in SECTIONS:
        body = '<div class="colhead"><span>Setting</span><span>Value</span><span>Effective · source</span></div>' + ''.join(srow(*r) for r in rows)
        sections += card(f'<span class="secthead">{name}<span class="n">{len(rows)}</span></span>', body, '<a class="link">Reset section</a>')
    save = f'<div class="savebar"><span class="t"><b class="ac">2 changes</b> · Reserve memory, Per-run max memory · apply to new runs</span>{btn("Discard")}{btn("Save 2 changes", "primary")}</div>'
    search = f'<div class="ssearch">{ic("search")}Find a setting (name, key or description)…</div>'
    save = save.replace('class="savebar"', 'class="savebar" style="position:static;margin-top:0"')
    return (f'<div class="settings"><nav class="subnav" aria-label="Settings sections">{index}</nav>'
            f'<div class="col">{search}<p class="tx3 s12" style="margin:-8px 0 0">A ceiling for this node\'s runs: projects ask, the node caps. Source: <b>default</b> = built in, <b>detected</b> = measured on the machine, <b>node</b> = set here.</p>{save}{sections}</div></div>')


# ---------------------------------------------------------------- 06 system
def system():
    def grid(rows):
        return '<div class="sysgrid">' + ''.join(f'<span class="k">{k}</span><span class="v">{v}</span>' for k, v in rows) + '</div>'
    hw = card('Hardware', grid([('CPU', 'AMD Ryzen 7 7700 · 16 threads · amd64'), ('Memory', '62.6 GB (swap 8 GB, 0.4 GB used)'), ('GPU', 'NVIDIA GeForce RTX 4070 · 12 GB · driver 580.95'), ('Temperature', '52 °C')]))
    os_ = card('Operating system', grid([('OS', 'Debian GNU/Linux 13 (trixie)'), ('Kernel', '6.12.48+deb13-amd64'), ('Host name', 'gpu-box'), ('Uptime', '23 d 4 h'), ('Updates', '3 pending (1 security) · apt · checked 2 h ago')]))
    disks = card('Disks', '<table class="t collapse"><thead><tr><th>Mount</th><th class="num">Free</th><th class="num">Size</th><th class="num">FS</th></tr></thead><tbody>'
                 '<tr><td class="nm mono">/</td><td class="num">391 GB</td><td class="num">931 GB</td><td class="num">ext4</td></tr>'
                 '<tr><td class="nm mono" title="/mnt/very/long/mount/point/for/the/backup/disk/of/the/house">/mnt/very/long/mount/point/for/the/backup/disk/of/the/house</td><td class="num">2.1 TB</td><td class="num">3.6 TB</td><td class="num">btrfs</td></tr></tbody></table>'
                 '<div class="cards-m"><div class="it"><div class="l1"><span class="nm mono">/</span></div><div class="l2"><span>391 GB free of 931 GB</span><span>ext4</span></div></div><div class="it"><div class="l1"><span class="nm mono">/mnt/very/long/mount/point/for/the/backup/disk/of/the/house</span></div><div class="l2"><span>2.1 TB free of 3.6 TB</span><span>btrfs</span></div></div></div>')
    docker = card('Docker', grid([('Version', '28.5.1 · overlayfs'), ('cgroup', 'v2 · systemd'), ('Runtimes', 'runc, nvidia'), ('Inventory', '7 running · 23 containers · 41 images (168 GB) · 12 volumes')]), '<a class="link">Containers →</a>')
    vm = card('VibeMachine', grid([('Version', '0.4.0 · protocol 31'), ('Data dir', '/var/lib/vibemachine/node'), ('Tools', 'claude 2.1.352 · codex 0.172.0 · git 2.47.3'), ('Accounts', 'claude/claude-main · codex/codex-gpu'), ('Network', '192.0.2.24 (enp5s0) · master https://192.0.2.20:3200 · skew 12 ms')]))
    image = card('Node image', '<p class="note">vibemachine:0.4.0-amd64 · pulled from the registry 2 d ago</p>', pill('amd64', 'tx2', True))
    targets = card('Deploy targets', '<p class="note">none declared (deploy-targets.yml on the node)</p>', '<span>read-only</span>')
    return '<div class="grid2"><div class="col">' + hw + os_ + disks + docker + vm + '</div><div class="col">' + image + targets + '</div></div>'


# ---------------------------------------------------------------- states
def state_offline():
    banner = (f'<div class="banner red">{ic("wifioff")}<div><div class="t">Unreachable since 14:02 (38 min)</div>'
              '<div class="d">Last heartbeat 38 min ago from 192.0.2.24. Its 2 runs were marked lost after 10 min; their tasks went back to ready. Values below are the last known ones.</div></div>'
              f'<div class="acts">{btn("Diagnose", icon="stetho")}</div></div>')
    n = dict(GPU_BOX, beat='last heartbeat 38 min ago', runs=0)
    t = tiles([('Health', '<span class="red">offline</span>', 'no heartbeat for 38 min', 'bad'), ('Load', '— <small>/ 16</small>', 'last 4.1', ''),
               ('Runs', '0 <small>/ 6</small>', '2 lost at 14:12', ''), ('Updates', '3', 'as of 2 h ago', '')])
    live = card('Live', '<div class="dim">' + meters([('CPU', 26, '26 % <small>· last</small>', 'teal'), ('RAM', 41, '25.7 <small>/ 62.6 GB</small>', 'teal'), ('Disk', 58, '540 <small>/ 931 GB</small>', 'teal')]) + '</div>', '<span class="mono">38 min ago</span>')
    body = t + '<div style="height:16px"></div><div class="grid2"><div class="col">' + live + runs_card([], 'Active runs') + '</div><div class="col">' + card('Lost runs', lrow('Shop', '14:12', 'dev · VM-212 · task back to ready', pill('lost', 'red')) + lrow('Sync Music', '14:12', 'test · review queue', pill('lost', 'red'))) + '</div></div>'
    return page('State · offline', n, 'Overview', body, banner,
                acts=btn('Diagnose', icon='stetho') + btn('', icon='more-v', sq=True, title='More: rename, remove node'),
                status=('unreachable', 'red'))


def state_cordoned():
    banner = (f'<div class="banner">{ic("ban")}<div><div class="t">Cordoned by you 25 min ago — no new runs</div>'
              '<div class="d">1 run is still active and finishes normally. Drain stops it now (its task goes back to ready).</div></div>'
              f'<div class="acts">{btn("Drain…", icon="stop")}{btn("Uncordon", "primary", icon="play")}</div></div>')
    t = tiles([('Health', '<span class="green">ok</span>', 'self-test 12 min ago', ''), ('Load', '1.8 <small>/ 16</small>', '11 % CPU', ''),
               ('Runs', '1 <small>/ 6</small>', 'draining: no new runs', 'warn'), ('Updates', '<span class="yellow">3</span>', '1 security', 'warn')])
    body = t + '<div style="height:16px"></div><div class="grid2"><div class="col">' + runs_card([RUNS[0]]) + '</div><div class="col">' + card('Placement', '<p class="note">Cordoned: placement refuses this node with “cordoned”. Scheduled runs wait or go to other nodes.</p>') + '</div></div>'
    return page('State · cordoned', dict(GPU_BOX, runs=1), 'Overview', body, banner,
                acts=btn('Diagnose', icon='stetho') + btn('Uncordon', icon='play') + btn('Drain…', icon='stop') + btn('', icon='more-v', sq=True, title='More'),
                status=('cordoned', 'yellow'))


def state_provisioning():
    banner = (f'<div class="banner blue">{ic("loader")}<div><div class="t">Being provisioned — step 4 of 5: Node service</div>'
              '<div class="d">The provisioning agent installs the node; it joins when the service starts. Resources and settings appear after the first heartbeat.</div></div>'
              f'<div class="acts">{btn("Open the session", "primary")}</div></div>')
    n = dict(GPU_BOX, name='lab-pc', gpu=None, cores='8 cores', ram='31.2 GB', runtimes=['docker'], beat='not joined yet', runs=0, devices=0, warn_overview=False, version='—', proto='—')
    steps = ''.join(lrow(t, s, '', pill(p, tone)) for t, s, p, tone in [
        ('Install Docker', '2 min', 'done', 'green'), ('vibem user and data dir', '4 s', 'done', 'green'),
        ('Allow the node port', '1 s', 'done', 'green'), ('Node service', 'running', 'running', 'blue'), ('Smoke test', '', 'waiting', 'tx3')])
    body = '<div class="grid2"><div class="col">' + card('Provisioning plan', steps, '<a class="link">Session page →</a>') + '</div><div class="col">' + card('Machine (from the probe)', '<div class="sysgrid"><span class="k">OS</span><span class="v">Debian GNU/Linux 12</span><span class="k">CPU</span><span class="v">Intel Core i7-8700 · 12 threads</span><span class="k">Memory</span><span class="v">31.2 GB</span><span class="k">GPU</span><span class="v">none found</span></div>') + '</div></div>'
    return page('State · provisioning', n, 'Overview', body, banner,
                acts=btn('Open the session', icon='terminal'), status=('provisioning', 'blue'))


def state_nogpu():
    n = PI
    t = tiles([('Health', '<span class="green">ok</span>', 'self-test 3 min ago · 9 checks', ''), ('Load', '1.7 <small>/ 4</small>', '43 % CPU · 64 °C', ''),
               ('Runs', '2 <small>/ 2</small>', 'full: next run waits', 'warn'), ('Updates', '0', 'checked 1 h ago', '')])
    live = card('Live', meters([('CPU', 43, '43 % <small>· 1.7 load</small>', 'teal'), ('RAM', 82, '6.5 <small>/ 7.9 GB</small>', 'yellow'),
                                ('Disk', 21, '95 <small>/ 449 GB</small>', 'teal'), ('Temp', 80, '64 <small>°C · limit 80</small>', 'yellow')]), '<span class="mono">just now</span>')
    return t + '<div style="height:16px"></div><div class="grid2"><div class="col">' + live + runs_card(RUNS[:2]) + '</div><div class="col">' + devices(gpu=False) + '</div></div>'


FILES = [
    ('01-overview.html', 'Overview', lambda: page('Overview', GPU_BOX, 'Overview', overview())),
    ('02-resources.html', 'Resources', lambda: page('Resources', GPU_BOX, 'Resources', resources())),
    ('03-runs.html', 'Runs', lambda: page('Runs', GPU_BOX, 'Runs', runs())),
    ('04-devices.html', 'Devices & GPUs', lambda: page('Devices', GPU_BOX, 'Devices &amp; GPUs', devices())),
    ('05-settings.html', 'Settings (2 unsaved changes)', lambda: page('Settings', GPU_BOX, 'Settings', settings())),
    ('06-system.html', 'System', lambda: page('System', GPU_BOX, 'System', system())),
    ('07-state-offline.html', 'State: offline', state_offline),
    ('08-state-cordoned.html', 'State: cordoned', state_cordoned),
    ('09-state-provisioning.html', 'State: provisioning', state_provisioning),
    ('10-state-no-gpu.html', 'State: no GPU (Pi)', lambda: page('State · no GPU', PI, 'Overview', state_nogpu())),
]

if __name__ == '__main__':
    for name, _, fn in FILES:
        (OUT / name).write_text(fn(), encoding='utf-8')
    print(f'wrote {len(FILES)} artboards to {OUT}')
