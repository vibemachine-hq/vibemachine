#!/usr/bin/env python3
"""File curated audit tasks: python3 file.py <tasks.json> (run from the repo root; shot paths are repo-relative or absolute). Each item: title, type, priority, labels[], milestone,
description, acc[], shots[[path, name]], key (set after filing; items with key are only re-checked for artifacts)."""
import json, os, subprocess, sys

os.makedirs('/tmp/audit/lead', exist_ok=True)

path = sys.argv[1]
items = json.load(open(path))
for it in items:
    if not it.get('key'):
        desc = it['description'].rstrip() + '\n\nScreenshots: `vibem artifact ls --task {KEY}` (from the VM-350 UI audit, seeded master `scripts/seed-ui.mjs`).\n'
        open('/tmp/audit/lead/desc.md', 'w').write(desc)
        cmd = ['vibem', 'task', 'add', it['title'], '-d', '@/tmp/audit/lead/desc.md', '--type', it.get('type', 'bug'),
               '--priority', str(it['priority']), '--milestone', it['milestone'], '--backlog', '--json']
        for l in it['labels']:
            cmd += ['--label', l]
        for a in it.get('acc', []):
            cmd += ['--acc', a]
        out = subprocess.run(cmd, capture_output=True, text=True)
        if out.returncode != 0:
            print('FAILED', it['title'], out.stderr[:500]); continue
        key = json.loads(out.stdout)['key']
        it['key'] = key
        # put the real key into the description's artifact line
        d2 = desc.replace('{KEY}', key)
        open('/tmp/audit/lead/desc.md', 'w').write(d2)
        subprocess.run(['vibem', 'task', 'set', key, '-d', '@/tmp/audit/lead/desc.md'], capture_output=True, text=True)
        json.dump(items, open(path, 'w'), indent=1, ensure_ascii=False)
    if not it.get('shots_done'):
        ok = True
        for shot, name in it.get('shots', []):
            r = subprocess.run(['vibem', 'artifact', 'add', shot, '--kind', 'screenshot', '--name', name, '--task', it['key']],
                               capture_output=True, text=True)
            if r.returncode != 0:
                ok = False; print('ARTIFACT FAILED', it['key'], shot, r.stderr[:300])
        it['shots_done'] = ok
        json.dump(items, open(path, 'w'), indent=1, ensure_ascii=False)
    print(it['key'], it['title'][:90])
