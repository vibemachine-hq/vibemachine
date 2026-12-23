/**
 * Every self-test fix that names a `vibem` command has an action (task VM-2820): the web UI does it with a button. Read
 * from the sources, so a new fix text is caught without a fixture that reaches it.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DoctorAction, type Account, type Node } from '@vibem/shared';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { nodeConnection, runChecks, type DoctorDeps } from './checks.js';

/** `vibem <word>`, not `vibem-master …`: those are for a master that is down, where no button can work. */
const COMMAND = /\bvibem [a-z]/;

/** Files whose texts name `vibem` commands but are no fix of a check, with the reason they need no action. */
const NOT_A_FIX: Record<string, string> = {
  'diagnostics.ts': 'briefs and errors for the controller, which works with the CLI',
  'service.ts': 'the health item says how to run the self-test again; the check itself carries the action',
};

/** The arguments of `bad(status, id, title, detail, fix, extra)`. */
const FIX = 4;
const EXTRA = 5;

/** The source of an argument with the local constants it names, so `fix` and `take` read as what they hold. */
function resolved(arg: ts.Expression, seen = new Set<string>()): string {
  let text = arg.getText();
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && !seen.has(n.text)) {
      for (let scope: ts.Node | undefined = n.parent; scope; scope = scope.parent) {
        if (!ts.isBlock(scope)) continue;
        const init = scope.statements
          .filter(ts.isVariableStatement)
          .flatMap((s) => [...s.declarationList.declarations])
          .find((d) => ts.isIdentifier(d.name) && d.name.text === n.text)?.initializer;
        if (!init) continue;
        seen.add(n.text);
        text += `\n${resolved(init, seen)}`;
        break;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(arg);
  return text;
}

/** Problems of one source file: fixes that name a command without an action, and commands outside any fix. */
function missingActions(name: string, source: string): string[] {
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
  const problems: string[] = [];
  const at = (n: ts.Node) => `${name}:${file.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
  const hasAction = (e: ts.Expression | undefined) => !!e && /\b(act|open)\(|\baction\b/.test(resolved(e));
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && n.expression.getText() === 'bad') {
      const fix = n.arguments[FIX];
      if (fix && COMMAND.test(resolved(fix)) && !hasAction(n.arguments[EXTRA]))
        problems.push(`${at(n)}: the fix names a \`vibem\` command and has no action`);
    }
    // A result written as an object (local.ts).
    if (ts.isObjectLiteralExpression(n)) {
      const prop = (key: string) => n.properties.find((p) => p.name?.getText() === key);
      const fix = prop('fix');
      if (fix && ts.isPropertyAssignment(fix) && COMMAND.test(resolved(fix.initializer)) && !prop('action'))
        problems.push(`${at(n)}: the fix names a \`vibem\` command and has no action`);
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  return problems;
}

const DIR = dirname(fileURLToPath(import.meta.url));

describe('self-test fixes and their actions (VM-2820)', () => {
  it('every fix text that names a `vibem` command has an action', () => {
    const files = readdirSync(DIR).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    expect(files).toContain('checks.ts');
    const problems = files
      .filter((f) => !(f in NOT_A_FIX))
      .flatMap((f) => missingActions(f, readFileSync(join(DIR, f), 'utf8')));
    expect(problems).toEqual([]);
  });

  it('finds a fix without one: written in place, through a constant, as an object', () => {
    const bad = (fix: string, extra = '') =>
      `const c = { run: () => { const f = ${fix}; return [bad('warn', 'x', 'X', 'd', f${extra})]; } };`;
    expect(missingActions('x.ts', bad("'Run `vibem node gc`.'"))).toHaveLength(1);
    expect(missingActions('x.ts', "bad('warn', 'x', 'X', 'd', `Run vibem backup ${n}`, at);")).toHaveLength(1);
    expect(missingActions('x.ts', "const r = { id: 'x', fix: 'Run `vibem backup`.' };")).toHaveLength(1);
    expect(missingActions('x.ts', bad("'Run `vibem backup`.'", ", act('backup', {})"))).toEqual([]);
    expect(missingActions('x.ts', bad("'Run `vibem-master restore`.'"))).toEqual([]);
  });

  const at = '2026-12-01T00:00:00.000Z';
  const refused = { state: 'invalid', reason: '401', invalid_at: at, last_ok_at: null };
  const deps = (over: Partial<DoctorDeps>): DoctorDeps => ({
    now: () => Date.parse(at),
    version: '1',
    dataDir: null,
    ...over,
  });
  const account = (over: object) =>
    ({ id: 'A1', name: 'codex-pi', provider: 'codex', state: 'ok', secret: null, nodes: ['N1'], ...over }) as Account;
  const actionOf = async (d: Partial<DoctorDeps>) => (await runChecks(deps(d))).map((c) => c.action);

  it('names what it acts on, in the shape the API declares', async () => {
    const node = (over: object) => ({ id: 'N1', name: 'pi', last_heartbeat: null, ...over }) as unknown as Node;
    const nodes = () => [node({ status: 'cordoned', cordon_reason: 'owner' })];
    const found = [
      ...(await actionOf({ nodes })),
      ...(await actionOf({ accounts: () => [account({ node_states: { N1: refused } })] })),
      ...(await actionOf({ accounts: () => [account({ state: 'invalid', secret: 'S' })] })),
      ...(await actionOf({ accounts: () => [account({ nodes: [] })] })),
      ...(await actionOf({ accounts: () => [account({})] })),
    ];
    expect(found).toMatchObject([
      { kind: 'uncordon', params: { node_id: 'N1' }, command: 'vibem node uncordon pi' },
      { kind: 'login', params: { account_id: 'A1', node_id: 'N1' } },
      { kind: 'replace_credential', params: { account_id: 'A1' } },
      { kind: 'login', params: { account_id: 'A1', node_id: null } },
      { kind: 'check_login', params: { account_id: 'A1' } },
    ]);
    for (const a of found) {
      expect(DoctorAction.parse(a)).toEqual(a);
      expect(a?.text ?? '').not.toMatch(COMMAND);
    }
  });

  it('an incompatible node offers its update, not Uncordon', () => {
    const n = { id: 'N1', name: 'pi', last_heartbeat: null, status: 'cordoned' as const };
    expect(nodeConnection({ ...n, cordon_reason: 'protocol_mismatch' })).toMatchObject({
      status: 'warn',
      action: { kind: 'open', params: { page: 'node_update', node_id: 'N1' } },
    });
  });
});
