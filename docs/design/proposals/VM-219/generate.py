# Generates the VM-219 artboards (run from the repo root: python3 docs/design/proposals/VM-219/generate.py).
import os
OUT = 'docs/design/proposals/VM-219'
NAV = ['Dashboard', 'Inbox', 'Activity', 'Projects', 'Nodes', 'Accounts', 'Settings']
def shell(title, nav, crumb, body, subnav=None, extra=''):
    navh = ''.join(f'<a class="{"on" if n == nav else ""}"><span class="dot"></span>{n}</a>' for n in NAV)
    sub = ''
    if subnav:
        items, on = subnav
        sub = '<nav class="subnav">' + ''.join(
            f'<a class="{"on" if i == on else ""}">{i}{"<span class=new>NEW</span>" if i == "Registry" else ""}</a>' for i in items) + '</nav>'
    return f'''<!doctype html>
<html lang="en" class="vm-dark">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>VM-219 · {title}</title><link rel="stylesheet" href="artboards.css"></head>
<body>
<div class="shell">
  <aside class="side"><div class="logo">Vibe<b>Machine</b></div><nav class="nav">{navh}</nav></aside>
  <div class="main">
    <header class="top"><span class="crumb">{crumb}</span><div class="search">Search · Ctrl K</div></header>
    {body if body.lstrip().startswith('<div class="tabs') or body.lstrip().startswith('<div class="phead') else ''}
    <div class="page">{sub}<div class="content">{'' if body.lstrip().startswith(('<div class="tabs','<div class="phead')) else body}</div></div>
  </div>
</div>
<nav class="bottombar"><a>Dashboard</a><a>Inbox</a><a>Projects</a><a>Nodes</a><a class="on">More</a></nav>
{extra}
</body></html>
'''
GLOBAL_SUB = (['General', 'MCP', 'Skills', 'Prompt builder', 'Notifications', 'Network &amp; security', 'Git provider', 'Registry', 'Secrets', 'API tokens', 'Updates'], 'Registry')

def header(desc_extra=''):
    return f'''<div><h1>Registry</h1><p class="lead">Where built images live: run images, environment-deploy images and the VibeMachine image per architecture. {desc_extra}</p></div>'''

def kind_card(kind, src='global'):
    seg = ''.join(f'<span class="{"on" if k == kind else ""}">{k}</span>' for k in ['none', 'gitea', 'external'])
    provs = {'global': '<span class="prov global">global</span>', 'default': '<span class="prov default">default</span>', 'project': '<span class="prov project">overridden here</span>'}
    return f'''<div class="row"><div class="k">Registry kind<small>registry.kind</small></div>
      <div class="seg">{seg}</div><div class="badges">{provs[src]}</div></div>'''

files = {}

# 01 — none (default, empty state)
files['01-settings-none.html'] = shell('Registry · none', 'Settings', 'Settings / <b>Registry</b>', f'''
{header()}
<section class="card">
  <div class="card-h"><h3>Where images live</h3></div>
  {kind_card('none', 'default')}
</section>
<section class="empty">
  <div class="ico">OCI</div>
  <h2>No registry — every node keeps its own images</h2>
  <div style="max-width:560px">This is the default. Each node builds the images it needs and keeps them in its local Docker store.
  That is fine on one node. With more nodes — or nodes of another architecture, like an amd64 machine joining an arm64
  master — a registry lets nodes pull what another node built, and new machines pull their VibeMachine image.</div>
  <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center">
    <button class="btn primary">Use the Gitea registry</button><button class="btn">Add an external registry</button>
  </div>
  <div class="frame-note">Gitea registry: the container registry of this instance's Gitea (Packages) — no extra service.</div>
</section>
<section class="card">
  <div class="card-h"><h3>What changes with a registry</h3></div>
  <dl class="kv">
    <dt>Run images</dt><dd>pushed after the build, pulled by other nodes instead of rebuilding</dd>
    <dt>Deploy images</dt><dd>environment deploys push and pull through it</dd>
    <dt>VibeMachine image</dt><dd>one per architecture; joining machines pull theirs</dd>
    <dt>Cleanup</dt><dd>a daily job keeps the current and the previous version of each image</dd>
  </dl>
</section>''', GLOBAL_SUB)

# 02 — gitea with test ok
files['02-settings-gitea.html'] = shell('Registry · gitea', 'Settings', 'Settings / <b>Registry</b>', f'''
{header()}
<section class="card">
  <div class="card-h"><h3>Where images live</h3><span class="pill green">● working · tested 2 min ago</span></div>
  {kind_card('gitea')}
  <div class="row"><div class="k">Gitea provider<small>from Git provider</small></div>
    <div class="input mono">gitea.example.com <span style="margin-left:auto" class="tag">bundled</span></div><div class="badges"><span class="prov global">global</span></div></div>
  <div class="row"><div class="k">Registry host<small>derived</small></div>
    <div class="mono" style="color:var(--tx2)">gitea.example.com <span style="color:var(--tx3)">(Gitea Packages · OCI)</span></div><div></div></div>
  <div class="row"><div class="k">Namespace<small>registry.namespace</small></div>
    <div><div class="input mono">vibemachine</div><div class="frame-note" style="margin-top:4px">Gitea owner or org; empty = each project's own repo owner</div></div><div class="badges"><span class="prov global">global</span></div></div>
  <div class="row"><div class="k">Credential<small>registry.secret</small></div>
    <div class="secret"><div class="input mono">{{{{secret:GITEA_PACKAGES_TOKEN}}}}</div><span class="pill green">packages read/write</span></div>
    <div class="badges"><button class="btn sm">Replace</button></div></div>
  <div class="row"><div class="k">Image names<small>preview</small></div>
    <div class="mono" style="color:var(--tx2);overflow-wrap:anywhere">gitea.example.com/vibemachine/sync-music-run:7f3a2c1</div><div></div></div>
</section>
<section class="card">
  <div class="card-h"><h3>Test</h3><span class="frame-note">login, then push and pull a 1 KB image through a node</span>
    <span style="margin-left:auto"></span><button class="btn">Test again</button></div>
  <ul class="steps">
    <li><span class="ok">✓</span>login on pi-main as packages token<span class="skip" style="margin-left:auto">120 ms</span></li>
    <li><span class="ok">✓</span>push vibem-registry-test:probe (1.1 KB)<span class="skip" style="margin-left:auto">640 ms</span></li>
    <li><span class="ok">✓</span>pull it back on pi-main<span class="skip" style="margin-left:auto">410 ms</span></li>
    <li><span class="ok">✓</span>delete the test package<span class="skip" style="margin-left:auto">90 ms</span></li>
  </ul>
</section>
<div class="savebar"><span class="frame-note">no unsaved changes</span><button class="btn" disabled>Discard</button><button class="btn primary" disabled>Save</button></div>
''', GLOBAL_SUB)

# 03 — external + test result states
states = [
  ('running', '<span class="spin"></span> Testing…', 'blue', '<li><span class="ok">✓</span>login</li><li><span class="run">●</span>push vibem-registry-test:probe…</li><li><span class="skip">○</span>pull</li>'),
  ('ok', '✓ Working', 'green', '<li><span class="ok">✓</span>login 180 ms</li><li><span class="ok">✓</span>push 1.2 s</li><li><span class="ok">✓</span>pull 0.8 s</li>'),
  ('login failed', '✕ Login failed', 'red', '<li><span class="bad">✕</span>401 unauthorized for user vibem-bot</li><li><span class="skip">○</span>push skipped</li>'),
  ('push denied', '✕ Push denied', 'red', '<li><span class="ok">✓</span>login</li><li><span class="bad">✕</span>403 denied: token lacks write:packages</li>'),
  ('unreachable', '✕ Unreachable', 'red', '<li><span class="bad">✕</span>registry.example.com:443 — connection timed out from pi-main (10 s)</li>'),
]
hints = {'login failed': 'Check the user and token in the secret.', 'push denied': 'Give the token write access to the namespace.', 'unreachable': "Check the URL and the node's network policy / DNS.", 'running': 'Runs as a job on a ready node; leaving the page keeps it going.', 'ok': 'Timings are from the node that ran the test.'}
sthtml = ''.join(f'''<div class="state"><div class="t"><span class="pill {c}">{lbl}</span><span class="frame-note">{n}</span></div><ul class="steps">{st}</ul><div style="color:var(--tx3);font-size:12px">{hints[n]}</div></div>''' for n, lbl, c, st in states)
files['03-settings-external.html'] = shell('Registry · external', 'Settings', 'Settings / <b>Registry</b>', f'''
{header()}
<section class="card">
  <div class="card-h"><h3>Where images live</h3><span class="pill yellow">● not tested since the last change</span></div>
  {kind_card('external')}
  <div class="row"><div class="k">Registry URL<small>registry.url</small></div><div class="input mono">registry.example.com</div><div class="badges"><span class="prov global">global</span></div></div>
  <div class="row"><div class="k">Namespace<small>registry.namespace</small></div><div class="input mono">acme/vibem</div><div class="badges"><span class="prov global">global</span></div></div>
  <div class="row"><div class="k">User<small>registry.user</small></div><div class="input mono">vibem-bot</div><div class="badges"><span class="prov global">global</span></div></div>
  <div class="row"><div class="k">Password or token<small>stored in the vault</small></div>
    <div class="secret"><div class="input ph">Paste the token — it goes straight to the vault</div><button class="btn">Save to vault</button></div>
    <div class="badges"><span class="frame-note">or pick {{{{secret:…}}}}</span></div></div>
</section>
<section class="card">
  <div class="card-h"><h3>Test result states</h3><span class="desc">One of these replaces the step list after "Test". Failed steps say what to fix; the next steps show as skipped.</span></div>
  <div class="states">{sthtml}</div>
</section>
<div class="savebar"><span class="frame-note">3 changes</span><button class="btn">Discard</button><button class="btn">Test</button><button class="btn primary">Save</button></div>
''', GLOBAL_SUB)

# 04 — project override + credentials missing
PROJ_SUB = (['General', 'MCP', 'Skills', 'Prompts', 'Packages', 'Registry', 'Secrets', 'Danger zone'], 'Registry')
files['04-project-override.html'] = shell('Project registry override', 'Projects', 'Projects / sync-music / <b>Settings</b>', f'''
<div class="phead"><h1>sync-music</h1><span class="pill green">active</span><span class="mono" style="color:var(--tx3)" >3 repos · 2 nodes</span></div>
<div class="tabs"><a>Controller</a><a>Board</a><a>Runs</a><a>Containers</a><a>Memory</a><a>Repos</a><a class="on">Settings</a></div>
''', None) .replace('<div class="content"></div>', '<div class="content">' + f'''
<div><h2>Registry</h2><p class="lead">This project uses its own registry instead of the platform's. Reset to inherit <a>Settings → Registry</a>.</p></div>
<div class="note err"><b>Credentials missing.</b> The secret <span class="mono">{{{{secret:SYNC_GHCR_TOKEN}}}}</span> is not in the vault any more, so nodes cannot push or pull.
Builds fall back to the local Docker store of each node until it is fixed. <a>Add the secret</a> · <a>Use the platform registry</a></div>
<section class="card">
  {kind_card('external', 'project')}
  <div class="row"><div class="k">Registry URL<small>registry.url</small></div><div class="input mono">ghcr.io</div><div class="badges"><span class="prov project">overridden here</span><button class="btn sm ghost">Reset</button></div></div>
  <div class="row"><div class="k">Namespace<small>registry.namespace</small></div><div class="input mono">acme-music</div><div class="badges"><span class="prov project">overridden here</span><button class="btn sm ghost">Reset</button></div></div>
  <div class="row"><div class="k">Credential<small>registry.secret</small></div><div class="secret"><div class="input mono" style="border-color:color-mix(in srgb,var(--red) 60%,transparent)">{{{{secret:SYNC_GHCR_TOKEN}}}}</div><span class="pill red">missing</span></div><div class="badges"><span class="prov project">overridden here</span></div></div>
  <div class="row"><div class="k">Platform value<small>inherited</small></div><div class="mono" style="color:var(--tx3);text-decoration:line-through">gitea · gitea.example.com/vibemachine</div><div class="badges"><a>inherited from platform →</a></div></div>
</section>
<section class="card"><div class="card-h"><h3>Test</h3><span style="margin-left:auto"></span><button class="btn" disabled title="Add the credential first">Test</button></div>
<div class="frame-note">Test needs the credential — add the secret first.</div></section>
''' + '</div>').replace('<div class="page"><div class="content">', '<div class="page"><nav class="subnav">' + ''.join(f'<a class="{"on" if i=="Registry" else ""}">{i}</a>' for i in PROJ_SUB[0]) + '</nav><div class="content">',1)

# 05 — usage + cleanup (global Registry page, below the settings) with long list
rows = [
 ('sync-music', 6, 14, '2.4 GB', 62, 'today 03:00 · deleted 4 versions (1.1 GB)', 'green'),
 ('vibe-machine', 9, 21, '5.8 GB', 100, 'today 03:00 · deleted 7 versions (2.0 GB)', 'green'),
 ('photo-sorter', 3, 6, '960 MB', 25, 'today 03:00 · nothing to delete', 'gray'),
 ('home-dashboard-with-a-rather-long-project-name', 2, 4, '410 MB', 11, 'today 03:00 · nothing to delete', 'gray'),
 ('recipe-api', 4, 9, '1.3 GB', 34, 'today 03:00 · failed: 503 from Gitea packages API', 'red'),
 ('platform images', 2, 5, '1.9 GB', 49, 'vibemachine amd64 + arm64 · kept by policy', 'gray'),
]
trs = ''.join(f'''<tr><td class="wide"><span class="mono">{p}</span></td><td class="num">{i} images</td><td class="num">{v} versions</td>
<td class="num"><span class="meter"><i style="width:{w}%"></i></span>{s}</td><td class="wide"><span class="pill {c}" >{"ok" if c=="green" else ("failed" if c=="red" else "—")}</span> <span style="color:var(--tx3);font-size:12px">{l}</span></td></tr>''' for p,i,v,s,w,l,c in rows)
files['05-usage-cleanup.html'] = shell('Registry usage and cleanup', 'Settings', 'Settings / <b>Registry</b> / Usage', f'''
<div><h1>Registry usage</h1><p class="lead">gitea.example.com/vibemachine · read from the Gitea packages API 5 min ago <a>Refresh</a></p></div>
<div class="kpis">
  <div class="kpi"><div class="label">Size</div><div class="v">12.8 GB</div><div class="s">of the Gitea data disk 41 %</div></div>
  <div class="kpi"><div class="label">Images</div><div class="v">26</div><div class="s">59 versions</div></div>
  <div class="kpi"><div class="label">Last cleanup</div><div class="v">03:00</div><div class="s">freed 3.1 GB · 1 project failed</div></div>
  <div class="kpi"><div class="label">Next cleanup</div><div class="v">in 21 h</div><div class="s">daily 03:00 (owner time)</div></div>
</div>
<section class="card">
  <div class="card-h"><h3>Cleanup</h3><span class="desc">Keeps the current and the previous version of every image; images in use by a run or a deployed environment are never deleted.</span></div>
  <div class="row"><div class="k">Schedule<small>registry.cleanup.cron</small></div><div class="input mono">0 3 * * *</div><div class="badges"><span class="prov default">default</span></div></div>
  <div class="row"><div class="k">Versions kept per image<small>registry.cleanup.keep</small></div><div class="input mono" style="width:80px">2</div><div class="badges"><span class="prov default">default</span></div></div>
  <div class="row"><div class="k">More than the policy</div><div style="color:var(--tx2)">Delete older versions now, untagged layers, or a whole project's images — shows what goes first and needs your confirmation.</div><div class="badges"><button class="btn danger">Prune more…</button></div></div>
</section>
<section class="card">
  <div class="card-h"><h3>Per project</h3><span class="frame-note" style="margin-left:auto">sorted by size · 6 of 6</span></div>
  <table class="table stack"><thead><tr><th>Project</th><th class="num">Images</th><th class="num">Versions</th><th class="num">Size</th><th>Last cleanup</th></tr></thead>
  <tbody>{trs}</tbody></table>
  <div class="frame-note" style="margin-top:8px">A row opens the project's images (Containers → Registry images).</div>
</section>''', GLOBAL_SUB[0] and (['General','MCP','Skills','Prompt builder','Notifications','Network &amp; security','Git provider','Registry','Secrets','API tokens','Updates'], 'Registry'))

# 06 — prune confirmation dialog over usage page (+ the inbox approval route)
checks = [
 ('on','sync-music-run','7 old versions (older than the previous)','1.6 GB'),
 ('on','vibe-machine-run','5 old versions','1.2 GB'),
 ('on','untagged layers','blobs no tag points to','820 MB'),
 ('', 'recipe-api-deploy', 'whole image — deployed to "staging" now', 'in use'),
]
chk = ''.join(f'''<div class="check"><span class="box {o}"></span><div><div class="mono">{n}</div><div style="color:var(--tx3);font-size:12px">{d}</div></div><span class="{"pill red" if s=="in use" else "num"}">{s}</span></div>''' for o,n,d,s in checks)
dialog = f'''<div class="scrim"><div class="dialog" role="dialog" aria-label="Prune the registry">
<div class="dh"><h3>Prune the registry</h3><span style="margin-left:auto;color:var(--tx3)">✕</span></div>
<div class="db">
  <div class="seg"><span class="on">Older versions</span><span>Untagged</span><span>A project</span></div>
  <div>{chk}</div>
  <div class="note warn"><b>Deleted versions cannot be restored.</b> Runs and environments that need one rebuild it (≈ 6 min per run image on this host).</div>
  <div style="display:flex;justify-content:space-between;color:var(--tx2)"><span>3 items</span><span class="mono">frees ≈ 3.6 GB</span></div>
</div>
<div class="df"><span class="frame-note" style="margin-right:auto">runs as a job · audited</span><button class="btn">Cancel</button><button class="btn danger">Prune 3 items</button></div>
</div></div>'''
base05 = files['05-usage-cleanup.html']
files['06-prune-confirm.html'] = base05.replace('<title>VM-219 · Registry usage and cleanup</title>', '<title>VM-219 · Prune confirmation</title>').replace('</body>', dialog + '\n</body>')

# 07 — project Containers tab: registry images section
imgs = [
 ('group','Run image','','','','',''),
 ('','sync-music-run','7f3a2c1','arm64, amd64','612 MB','current','arm64 built on pi-main, amd64 on deck-amd64 · 2 h ago'),
 ('','sync-music-run','5be09d4','arm64','608 MB','previous','yesterday'),
 ('group','Environment deploys','','','','',''),
 ('','sync-music-web','v1.14.2','arm64','184 MB','current','staging · deployed 3 h ago'),
 ('','sync-music-web','v1.14.1','arm64','183 MB','previous','—'),
 ('','sync-music-worker','v1.14.2','arm64','96 MB','current','staging'),
]
def pillfor(s):
    return {'current':'<span class="pill green">current</span>','previous':'<span class="pill gray">previous</span>'}.get(s,'')
irows=''
for g,n,t,a,sz,st,u in imgs:
    if g=='group': irows+=f'<tr class="group"><td colspan="6">{n}</td></tr>'; continue
    irows+=f'<tr><td class="wide"><span class="mono">{n}</span> <span class="tag">{t}</span></td><td>{"".join(f"<span class=tag>{x.strip()}</span> " for x in a.split(","))}</td><td class="num">{sz}</td><td>{pillfor(st)}</td><td class="wide" style="color:var(--tx3);font-size:12px">{u}</td><td class="hide-phone"><button class="btn sm ghost">Copy ref</button></td></tr>'
irows = irows.replace('deck-amd64 pulled 2 h ago (built on pi-main? no: built on deck-amd64)','built on deck-amd64 (native) · pulled by pi-main: no (arm64)')
files['07-project-images.html'] = shell('Project registry images', 'Projects', 'Projects / sync-music / <b>Containers</b>', '''
<div class="phead"><h1>sync-music</h1><span class="pill green">active</span></div>
<div class="tabs"><a>Controller</a><a>Board</a><a>Runs</a><a class="on">Containers</a><a>Memory</a><a>Repos</a><a>Settings</a></div>''').replace('<div class="content"></div>', '<div class="content">' + f'''
<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center"><span class="seg"><span>Containers</span><span>Local images</span><span class="on">Registry images</span><span>Volumes</span></span>
<span class="frame-note hide-phone" style="margin-left:auto">gitea.example.com/vibemachine · 5 images · 7 versions · 2.4 GB</span></div>
<section class="card">
  <table class="table stack"><thead><tr><th>Image · tag</th><th>Arch</th><th class="num">Size</th><th>Keep</th><th>Used by</th><th></th></tr></thead><tbody>{irows}</tbody></table>
  <div class="frame-note" style="margin-top:8px">Cleanup keeps current + previous per image (and arch). Deleting one version: row menu → Delete (confirmation).</div>
</section>
<section class="card"><div class="card-h"><h3>Platform image</h3><span class="desc">The VibeMachine image per architecture (VM-207) is platform-wide: Settings → Registry → Usage, "platform images".</span></div>
<table class="table stack"><tbody><tr><td class="wide"><span class="mono">vibemachine</span> <span class="tag">0.9.3</span></td><td><span class="tag">arm64</span> <span class="tag">amd64</span></td><td class="num">735 MB</td><td><span class="pill green">current</span></td><td class="wide" style="color:var(--tx3);font-size:12px">multi-arch manifest · amd64 built on deck-amd64</td><td class="hide-phone"></td></tr></tbody></table></section>
''' + '</div>')

# 08 — loading / error / long text states
files['08-states.html'] = shell('Registry states', 'Settings', 'Settings / <b>Registry</b>', f'''
{header()}
<div class="label">Loading</div>
<section class="card" aria-busy="true">
  <div class="row"><div class="skel" style="width:140px"></div><div class="skel" style="width:60%"></div><div class="skel" style="width:60px"></div></div>
  <div class="row"><div class="skel" style="width:110px"></div><div class="skel" style="width:45%"></div><div class="skel" style="width:60px"></div></div>
  <div class="row"><div class="skel" style="width:160px"></div><div class="skel" style="width:70%"></div><div class="skel" style="width:60px"></div></div>
</section>
<div class="label">Error loading the usage</div>
<div class="note err"><b>Could not read the registry usage.</b> Gitea packages API answered 503 at 01:42. Settings still work; usage shows again when it answers. <button class="btn sm" style="margin-left:6px">Retry</button></div>
<div class="label">Gitea kind without a Gitea provider</div>
<div class="note warn"><b>No Gitea provider is configured.</b> The Gitea registry uses the Git provider's Gitea. <a>Set up the Git provider</a> or choose external.</div>
<div class="label">Long values</div>
<section class="card">
  <div class="row"><div class="k">Namespace<small>registry.namespace</small></div><div class="input mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">organisation-with-a-really-long-name/sub-namespace-for-vibemachine-images-2026</div><div class="badges"><span class="prov global">global</span></div></div>
  <div class="row"><div class="k">Image names<small>preview</small></div><div class="mono" style="color:var(--tx2);overflow-wrap:anywhere">registry.internal.example.com:5443/organisation-with-a-really-long-name/sub-namespace-for-vibemachine-images-2026/home-dashboard-with-a-rather-long-project-name-run:7f3a2c1</div><div></div></div>
  <div class="row"><div class="k">Project «Музыка»<small>non-Latin project</small></div><div class="mono" style="color:var(--tx2)">gitea.example.com/vibemachine/muzyka-run:7f3a2c1 <span style="color:var(--tx3)">(slug, never the display name)</span></div><div></div></div>
</section>''', GLOBAL_SUB)

for name, html in files.items():
    with open(os.path.join(OUT, name), 'w') as f: f.write(html)
print('\n'.join(sorted(files)))
