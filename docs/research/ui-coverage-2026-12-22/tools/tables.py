#!/usr/bin/env python3
"""UI coverage audit VM-2225: writes inventory/{api,cli,config}.tsv from the JSON of ops.mjs, cli.mjs, config.mjs and settings-pages.js.

The machine answers (auto-yes, auto-partly, auto-no; row, no row seen) are a first look, not a verdict: `checked` stays empty until
somebody read the code or opened the page. Rows that already have a `checked` value keep it, with their note and task.
  python3 -I tables.py <dir with ops.json cli.json config.json setpages.txt>
"""
import csv
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, '..', 'inventory')
SRC = sys.argv[1]
os.makedirs(OUT, exist_ok=True)
LIST = {'query.cursor', 'query.limit', 'query.fields', 'query.filter'}


def load(name):
    return json.load(open(os.path.join(SRC, name)))


def write(name, head, rows):
    path = os.path.join(OUT, name)
    old = {}
    if os.path.exists(path):
        with open(path) as f:
            old = {r[head[0]]: r for r in csv.DictReader(f, delimiter='\t')}
    with open(path, 'w', newline='') as f:
        w = csv.writer(f, delimiter='\t', lineterminator='\n')
        w.writerow(head)
        for r in rows:
            k = old.get(r[0], {})
            w.writerow(r + [k.get('checked', ''), k.get('note', ''), k.get('task', '')])


api = []
for o in load('ops.json'):
    miss = [k for k in o['webMissing'] if k not in LIST]
    ui = 'deprecated' if o['deprecated'] else 'auto-no' if not o['web'] else 'auto-partly' if miss else 'auto-yes'
    at = o['web'][0].replace('packages/web/src/', '') if o['web'] else ''
    api.append([o['op'], f"{o['method']} {o['path']}", ','.join(o['scopes']), 'yes' if o['cli'] else 'no', ui, at,
                ' '.join(miss) if o['web'] else ''])
write('api.tsv', ['operation', 'route', 'scopes', 'cli', 'ui', 'web_call', 'fields_not_seen_in_the_call', 'checked', 'note', 'task'], api)
write('cli.tsv', ['command', 'args', 'options', 'summary', 'checked', 'note', 'task'],
      [[c['cmd'], ' '.join(c['args']), ' '.join(c['options']), c['summary'][:160]] for c in load('cli.json')])

pages = json.loads(open(os.path.join(SRC, 'setpages.txt')).read().split('\n')[0])
where = {'global': {}, 'project': {}}
for page, rows in pages.items():
    for key, on in rows:
        where['project' if page.startswith('/projects') else 'global'].setdefault(key, []).append(on)
cfg = []
for c in load('config.json'):
    cell = []
    for layer in ('global', 'project'):
        hit = where[layer].get(c['path'], [])
        # A per-mode key that equals its group's default is folded into the default row ("+ exception for…", VM-1682).
        parts = c['path'].split('.')
        fold = any('.'.join(parts[:i] + ['default'] + parts[i + 1:]) in where[layer] for i in range(1, len(parts)))
        cell.append('row' if any(hit) else 'read-only' if hit else 'default row' if fold else 'no row seen')
    cfg.append([c['path'], c['label'], c['group'], c['control'], 'yes' if c['basic'] else 'no', *cell])
write('config.tsv', ['key', 'label', 'group', 'control', 'basic', 'global_page', 'project_page', 'checked', 'note', 'task'], cfg)
print(len(api), 'operations,', len(cfg), 'keys')
