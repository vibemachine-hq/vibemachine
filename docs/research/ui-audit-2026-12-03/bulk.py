# VM-597 gap round: bugs beyond the run's task guard, as a `vibem task bulk` file for the controller.
#   python3 docs/research/ui-audit-2026-12-03/bulk.py    → docs/research/ui-audit-2026-12-03/bulk-batch.json
# Screenshots are uploaded as artifacts of run 01M8XW4M (linked to VM-597); each description names their ids.
# Research tool, not product code. Findings: /tmp/audit/findings-{f,g,h,i}.json of the run.
import json, os, subprocess

PROJECT = '01M8KQ8ZPWCH0EG319J23WADPP'
MS = {'M5': '01M8KQ9K1XMPT1W2Q1YCQ4VKGV', 'M7': '01M8KQ9TEF61FPD1DB4K783WZX', 'M8': '01M8KQ9TK7BNXQAK50PF29BX4V'}
F = {}
for g in 'fghi':
    for i, f in enumerate(json.load(open(f'/tmp/audit/findings-{g}.json')), 1):
        F[f'{g}{i}'] = f
OUT = os.path.join(os.path.dirname(__file__), 'bulk-batch.json')
CACHE = '/tmp/audit/bulk-artifacts.json'
arts = json.load(open(CACHE)) if os.path.exists(CACHE) else {}

# (ref, finding ids, title, priority, milestone, labels, extra note)
BUGS = [
    ('f6', ['f6'], "Phone: run disclosures and filters have hit areas under 44 px ('Why it failed', 'Output (n lines)', 'Open the run log', 'All modes')", 2, 'M5', ['runs', 'a11y'], 'VM-367 fixed links and buttons; <summary> and <select> are not covered by its hit-area rule.'),
    ('h7', ['h7'], "Settings › Notifications 'Links in messages' offers a one-click 'Use http://127.0.0.1:<port>' — a loopback address a phone never reaches", 2, 'M8', ['settings', 'notifications'], 'Same class as VM-408 (join command used the loopback origin).'),
    ('h14', ['h14', 'h20'], "Settings › MCP table contradicts what projects get: 'Default modes' says 'no modes' for servers that are on, and vibem shows 'unchecked · – · –' although its cost is known", 2, 'M5', ['settings', 'mcp'], ''),
    ('i2', ['i2'], "Unreachable node: 'Update anyway' stays enabled and ends in 409 not_connected; 'Update packages…' is disabled without a reason", 2, 'M7', ['nodes'], ''),
    ('i5', ['i5'], "Phone node Settings: the Taints description runs under the 'DEFAULT' badge; tag rows squeeze descriptions into half the width", 2, 'M7', ['nodes'], ''),
    ('i26', ['i26'], "Workbench offers 'Open browser' / 'Open terminal' while the only ready node reports 'Docker unavailable' (container sessions cannot start)", 2, 'M5', ['workbench', 'nodes'], 'VM-401 covered the no-ready-node case only; VM-619 the Files pane.'),
    ('f2', ['f2'], "Run › Transcript of a failed or lost run without events always says 'The run failed before its agent wrote anything' — also after 41 min or 64k tokens", 3, 'M5', ['runs'], 'Follow-up of VM-393 / VM-371 (status-aware empty texts): the failed branch ignores tokens and duration.'),
    ('f1', ['f1', 'g2'], "Ended runs' side panel still says 'yet': 'No task verified yet …' on finished test runs, 'No branch yet.' on every ended run and on chat/controller sessions", 3, 'M5', ['runs'], ''),
    ('f12', ['f12'], "Run › Artifacts: hint 'Compare with run puts the same-named screenshot …' shown although no Compare control is offered", 3, 'M5', ['runs'], ''),
    ('f15', ['f15'], "Run page uses 'cache' for two numbers: header = cache read only, transcript stats = read + write", 3, 'M5', ['runs'], ''),
    ('h1', ['h1'], "Settings › Registry 'Test' is enabled with no connected node and no usable registry address", 3, 'M8', ['settings', 'registry'], ''),
    ('h8', ['h8'], "Settings › Notifications says 'Quiet hours and the morning digest are under General' while the digest is edited right below; channels and digest are editable in two sections", 3, 'M8', ['settings', 'notifications'], 'Related to VM-360 (done: one place per key inside Notifications); this is Notifications vs General.'),
    ('h12', ['h12'], "Diagnostics on a master with no node and no account reports '0 failing · 1 warning · 10 ok': nothing says nothing can run", 3, 'M8', ['diagnostics'], ''),
    ('h17', ['h17', 'h18'], "Workshops: 'Scheduler is off … Run now · Turn on' banner and product-only scheduler keys in Settings › General although the scheduler never runs workshops", 3, 'M5', ['workshop', 'settings'], ''),
    ('i1', ['i1'], 'Unreachable node: only the Live meters and CPU/RAM stacks are greyed; stat tiles, VRAM bar, pending updates, device pills and System values look live', 3, 'M7', ['nodes'], ''),
    ('i3', ['i3'], "Node › Resources › GPUs: '64 % · 6.0 GB / 16.0 GB VRAM' under a VRAM bar filled to 37 % (64 % is compute load, label lost)", 3, 'M7', ['nodes'], ''),
    ('i6', ['i6'], "Node Settings › Cordon / drain shows the connection state 'unreachable' with source 'NODE' (= set here) although nobody set it", 3, 'M7', ['nodes'], ''),
    ('i9', ['i9'], "Node › Runs lists only active runs: once an unreachable node's runs are lost the tab says 'No run on this node right now' with no recent/lost runs", 3, 'M7', ['nodes'], ''),
    ('i28', ['i28'], "EnvironmentCard says 'Runs on: any node, no Docker' next to a 'docker compose …' deploy command and a Docker health check, without a warning", 3, 'M8', ['environments', 'deploy'], ''),
]


def upload(path):
    if path in arts:
        return arts[path]
    r = subprocess.run(['vibem', 'artifact', 'add', path, '--kind', 'screenshot', '--mime', 'image/png', '--name',
                        'vm597-' + os.path.basename(path), '--json'], capture_output=True, text=True)
    if r.returncode:
        raise SystemExit(r.stderr[:300])
    arts[path] = json.loads(r.stdout)['id']
    json.dump(arts, open(CACHE, 'w'), indent=1)
    return arts[path]


ops = []
for ref, ids, title, prio, ms, labels, note in BUGS:
    fs = [F[i] for i in ids]
    shots = [s for f in fs for s in f['screenshots'] if s.endswith('.png') and os.path.exists(s)][:3]
    art = [upload(s) for s in shots]
    parts = []
    for f in fs:
        parts.append(f"**Screen:** {f['screen']} — `{f['path']}`\n\n**Viewport / theme:** {', '.join(f['variants'])}\n\n"
                     f"**What is wrong:** {f['wrong']}\n\n**Expected:** {f['expected']}\n\n**Likely cause:** {f['cause'] or 'not located'}")
    desc = '\n\n---\n\n'.join(parts)
    if note:
        desc += f'\n\n**Note:** {note}'
    desc += ('\n\n**Acceptance:** the expected behaviour above holds; e2e at 1280 and 390 px (light and dark).'
             '\n\nFound by UI audit round 2, VM-597 (report docs/research/UI-AUDIT-2026-12-03.md; gap round; throwaway '
             'masters from this tree, seeded with scripts/seed-ui.mjs; live node = node agent in the VM-266 replay mode). '
             f"Screenshots: artifacts {', '.join(art)} of run 01M8XW4M142C7AQ0M2EZCDC41J (also listed under "
             '`vibem artifact ls --task VM-597`); once filed: `vibem artifact ls --task <KEY>`.')
    ops.append({'op': 'create', 'project_id': PROJECT, 'ref': f'vm597-{ref}', 'task': {
        'title': title, 'description': desc,
        'acceptance': ['The expected behaviour in the description holds (unit test)', 'e2e at 1280 and 390 px (light and dark)'],
        'type': 'bug', 'status': 'backlog', 'priority': prio, 'milestone_id': MS[ms], 'labels': ['ui'] + labels}})
json.dump({'ops': ops}, open(OUT, 'w'), indent=1, ensure_ascii=False)
print(len(ops), 'ops ->', OUT)
