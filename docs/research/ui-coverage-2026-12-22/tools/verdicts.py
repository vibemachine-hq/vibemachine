#!/usr/bin/env python3
"""UI coverage audit VM-2225: fills `checked`, `note` and `task` of inventory/*.tsv: yes, partly, no or excluded.

The rules below are the verdicts of the audit. An operation without a rule is `yes` when the web UI calls it; a command gets the
verdict of the operations it calls (cliops.mjs); a config key is `yes` when a settings page shows its row.
  python3 -I docs/research/ui-coverage-2026-12-22/tools/verdicts.py <cliops.json> [--review]
"""
import csv
import json
import os
import sys

HERE = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
INV = os.path.join(HERE, 'inventory')
RULES = json.load(open(os.path.join(HERE, 'verdicts.json')))
filed = json.load(open(os.path.join(HERE, 'filed.json')))
cliops = json.load(open(sys.argv[1]))
review = '--review' in sys.argv


def read(name):
    with open(os.path.join(INV, name)) as f:
        return list(csv.DictReader(f, delimiter='\t'))


def write(name, rows):
    with open(os.path.join(INV, name), 'w', newline='') as f:
        w = csv.DictWriter(f, list(rows[0]), delimiter='\t', lineterminator='\n')
        w.writeheader()
        w.writerows(rows)


def put(r, verdict, note, task=''):
    r['checked'], r['note'], r['task'] = verdict, note, ' '.join(filed.get(t, t) for t in task.split())


def rule(table, key):
    """A rule by exact name, else by the longest prefix written as `name *`."""
    rules = RULES[table]
    if key in rules:
        return rules[key]
    hits = [k for k in rules if k.endswith('*') and key.startswith(k[:-1])]
    return rules[max(hits, key=len)] if hits else None


api = read('api.tsv')
for r in api:
    x = rule('api', r['operation'])
    if x:
        put(r, *x)
    elif r['ui'] == 'deprecated':
        put(r, 'excluded', 'deprecated')
    elif r['ui'] in ('auto-yes', 'auto-partly'):
        put(r, 'yes', '')
    else:
        put(r, '?', '')
write('api.tsv', api)
of = {r['operation']: r for r in api}

cli = read('cli.tsv')
for r in cli:
    x = rule('cli', r['command'])
    if x:
        put(r, *x)
        continue
    c = cliops.get(r['command'])
    ops = [of[o] for o in (c['own'] or c['all']) if o in of] if c else []
    # The reads a command needs to resolve a name or a version say nothing about what it is for.
    main = [o for o in ops if not o['route'].startswith('GET')] or ops
    got = {o['checked'] for o in main}
    if not main or '?' in got:
        put(r, '?', '')
    elif len(got) == 1:
        put(r, got.pop(), '; '.join(sorted({o['note'] for o in main if o['note']})), ' '.join(sorted({o['task'] for o in main if o['task']})))
    else:
        put(r, 'partly' if got & {'no', 'partly'} else 'yes', '', ' '.join(sorted({o['task'] for o in main if o['task']})))
write('cli.tsv', cli)

cfg = read('config.tsv')
for r in cfg:
    x = rule('config', r['key'])
    if x:
        put(r, *x)
    elif 'row' in r['global_page'] and 'no row' not in r['global_page']:
        whole = 'no row' in r['project_page']
        put(r, 'yes', 'whole master only: no row in a project' if whole else '')
    else:
        put(r, '?', '')
write('config.tsv', cfg)

for name, rows, key in (('api', api, 'operation'), ('cli', cli, 'command'), ('config', cfg, 'key')):
    n = {}
    for r in rows:
        n[r['checked']] = n.get(r['checked'], 0) + 1
    print(name, len(rows), n)
    if review:
        for v in ('?', 'no', 'partly', 'excluded'):
            print(f'  {v}:', ', '.join(r[key] for r in rows if r['checked'] == v))
