# VM-597 gap pass: append evidence / checklist items to open tasks (description section + screenshots). Research tool.
#   python3 docs/research/ui-audit-2026-12-03/evidence.py      (idempotent via /tmp/audit/evidence.json)
import json, os, subprocess
F = {}
for g in 'fghi':
    for i, f in enumerate(json.load(open(f'/tmp/audit/findings-{g}.json')), 1):
        F[f'{g}{i}'] = f
# finding ids per open task: evidence of an open item, or a new checklist item for that screen's cosmetics task
MAP = {
    'VM-623': ['f3', 'f4', 'f5', 'f7', 'f8', 'f9', 'f10', 'f11', 'f13', 'f14', 'f16', 'f17', 'g1', 'g3', 'g4', 'g5'],
    'VM-608': ['i24'], 'VM-616': ['i25'], 'VM-619': ['i27'],
    'VM-431': ['i13', 'i4', 'i7', 'i8', 'i10', 'i11', 'i12'],
    'VM-430': ['h6', 'h10', 'h2', 'h3', 'h4', 'h5', 'h11', 'h13', 'h16'],
    'VM-427': ['h15', 'h19', 'h21'],
    'VM-424': ['i14', 'i15', 'i16', 'i17', 'i18', 'i19'],
    'VM-423': ['i20'], 'VM-433': ['i21', 'i22', 'i23'], 'VM-426': ['i29', 'i30', 'i31', 'i32'],
    'VM-428': ['i33'], 'VM-429': ['i34', 'i35'], 'VM-425': ['i36'],
}
STATE = '/tmp/audit/evidence2.json'
done = json.load(open(STATE)) if os.path.exists(STATE) else {}
def run(*a):
    r = subprocess.run(['vibem', *a], capture_output=True, text=True)
    if r.returncode: raise SystemExit(f'{a[:3]}: {r.stderr[:300]}')
    return r.stdout
for key, ids in MAP.items():
    if key in done: continue
    t = json.loads(run('task', 'show', key, '--json'))
    lines = ['', '', '## Round 2, gap pass (UI audit VM-597, 2026-12-03)', '']
    for fid in ids:
        f = F[fid]
        new = not f.get('existing')
        item = f"- [ ] {'New item: ' if new else 'Still seen / more evidence: '}{f['title']}. {f['wrong']}"
        if new: item += f" Expected: {f['expected']}" + (f" Cause: {f['cause']}." if f.get('cause') else '')
        item += f" ({f['screen']}; {', '.join(f['variants'])})"
        lines.append(item)
    lines.append('')
    lines.append('Report: docs/research/UI-AUDIT-2026-12-03.md. Screenshots: `vibem artifact ls --task ' + key + '`')
    desc = (t.get('description') or '') + '\n'.join(lines)
    run('task', 'set', key, '--if-version', str(t['version']), '-d', desc)
    n = 0
    for fid in ids:
        for s in F[fid]['screenshots'][:2]:
            if os.path.exists(s) and s.endswith('.png'):
                run('artifact', 'add', s, '--kind', 'screenshot', '--name', f'vm597-{fid}-{os.path.basename(s)}', '--task', key); n += 1
    done[key] = ids
    json.dump(done, open(STATE, 'w'), indent=1)
    print(key, ids, 'shots', n)
