#!/usr/bin/env python3
"""UI looks audit VM-2224: writes the findings tables of findings.md (between the two markers) from findings/*.json, filed.json and
artifacts.json. Run with python3 -I from the repo root after filing, then prettier on findings.md."""
import json
import os
import re

HERE = os.path.dirname(os.path.abspath(__file__))
AREAS = [('lead', 'Shared components and states'), ('work', 'Dashboard, projects, board, tasks, runs'),
         ('talk', 'Inbox, chats, workshop, workbench, memory, automation, search'),
         ('conn', 'Integrations, AI accounts, nodes, pipelines'), ('conf', 'Settings, usage, activity, setup wizard'),
         ('live', 'Live node, dialogs and states (third run)')]
load = lambda n: json.load(open(os.path.join(HERE, n)))
filed, arts = load('filed.json'), load('artifacts.json')
text = lambda v: ' '.join(v) if isinstance(v, list) else str(v or '')
cell = lambda v: re.sub(r'\s+', ' ', text(v)).replace('|', '\\|').replace('<', '&lt;').replace('*', '\\*')
rows, out = [], []
for area, title in AREAS:
    out += [f'### {title}', '', '| Task | P | Where | What is wrong | Proposed look | Screenshots |', '|---|---|---|---|---|---|']
    for f in load(f'findings/{area}.json')['findings']:
        key = filed.get(f['id']) or (f"merged into {f['merged_into']}" if f.get('merged_into') else 'not filed')
        shots = ', '.join(arts[p] for p in f['shots'] if p in arts)
        where = f"{cell(f['screen'])} ({cell(f.get('widths'))} px, theme {cell(f.get('themes'))}, mode {cell(f.get('mode'))})"
        out.append(f"| {key} ({f['id']}) | {f['severity']} | {where} | **{cell(f['title'])}.** {cell(f['wrong'])} | {cell(f['propose'])} | {shots} |")
        if f['id'] in filed:
            rows.append((f['severity'], filed[f['id']], f['title']))
    out.append('')
path = os.path.join(HERE, 'findings.md')
s = open(path).read()
a, b = '<!-- findings:start -->', '<!-- findings:end -->'
s = s[:s.index(a) + len(a)] + '\n\n' + '\n'.join(out) + '\n' + s[s.index(b):]
open(path, 'w').write(s)
for p in ('P1', 'P2', 'P3'):
    print(p, len([r for r in rows if r[0] == p]), ', '.join(sorted(r[1] for r in rows if r[0] == p)))
