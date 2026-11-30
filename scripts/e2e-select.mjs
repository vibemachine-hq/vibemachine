// Selects the UI e2e tests a change affects (task VM-212, DECISIONS 2026-11-30).
// `node scripts/e2e-select.mjs`        prints the selection as JSON
// `node scripts/e2e-select.mjs --run`  prints it, then runs `pnpm e2e` with it (used by scripts/gate.sh)
// Changed files = diff against the merge base (origin/$VIBEM_MERGE_TO, else origin/main, else main) + uncommitted.
// VIBEM_GATE_E2E=all forces the full suite. Unsure -> full suite; never a silent skip.
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const TEST_FILE = /\.test\.(ts|tsx|mjs)$/;
const FULL_INFRA = [
  'e2e/global-setup.ts',
  'e2e/playwright.config.ts',
  'e2e/tsconfig.json',
  'scripts/seed-ui.mjs',
  'scripts/gate.sh',
  'scripts/e2e-select.mjs',
  'e2e/affected.json',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'packages/web/package.json',
  'packages/web/vite.config.ts',
  'packages/web/index.html',
];

const matches = (file, p) => (p.endsWith('/') ? file.startsWith(p) : file === p);

/** @returns {{mode:'none'|'full'|'subset', reason:string, grep?:string, specs?:string[]}} */
export function selectE2e(changed, map, env = {}) {
  if (env.VIBEM_GATE_E2E === 'all') return { mode: 'full', reason: 'VIBEM_GATE_E2E=all' };
  const files = changed.filter((f) => f && !TEST_FILE.test(f) && !f.endsWith('.md'));
  const greps = new Set();
  const specs = new Set();
  const why = [];
  for (const f of files) {
    if (FULL_INFRA.includes(f)) return { mode: 'full', reason: `shared infra changed: ${f}` };
    if (map.specs.includes(f)) {
      specs.add(f);
      why.push(`${f} (its own spec)`);
    } else if (f.startsWith('e2e/')) {
      return { mode: 'full', reason: `e2e file not mapped to one spec: ${f}` };
    } else if (f.startsWith('packages/web/')) {
      const hit = map.rules.filter((r) => r.paths.some((p) => matches(f, p)));
      if (!hit.length) return { mode: 'full', reason: `web file not mapped (shared UI or unknown): ${f}` };
      for (const r of hit) greps.add(r.grep);
      why.push(f);
    } else if (f.startsWith('packages/shared/') || f.startsWith('packages/agent-adapters/')) {
      return { mode: 'full', reason: `shared API types may reach the web: ${f}` };
    }
    // master / node / cli / scripts / images: no web impact
  }
  if (!greps.size && !specs.size) {
    return {
      mode: 'none',
      reason: files.length ? 'no web, e2e or shared change (master/node/cli/docs only)' : 'no changes',
    };
  }
  return {
    mode: 'subset',
    reason: `changed: ${why.join(', ')}`,
    grep: greps.size ? [...greps].join('|') : undefined,
    specs: [...specs],
  };
}

const git = (...a) => spawnSync('git', a, { encoding: 'utf8' });

function changedFiles(env) {
  const mergeTo = env.VIBEM_MERGE_TO || 'main';
  let base;
  for (const ref of [`origin/${mergeTo}`, mergeTo]) {
    const r = git('merge-base', 'HEAD', ref);
    if (r.status === 0 && r.stdout.trim()) {
      base = r.stdout.trim();
      break;
    }
  }
  if (!base) return null;
  const diff = git('diff', '--name-only', base);
  const untracked = git('ls-files', '--others', '--exclude-standard');
  if (diff.status !== 0 || untracked.status !== 0) return null;
  return [...diff.stdout.split('\n'), ...untracked.stdout.split('\n')].filter(Boolean);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const map = JSON.parse(readFileSync(new URL('../e2e/affected.json', import.meta.url), 'utf8'));
  const changed = changedFiles(process.env);
  const sel = changed ? selectE2e(changed, map, process.env) : { mode: 'full', reason: 'merge base unknown' };
  const note = {
    none: `e2e skipped: ${sel.reason}`,
    full: `e2e full suite: ${sel.reason}`,
    subset: `e2e subset [${[sel.grep && `grep ${sel.grep}`, ...(sel.specs ?? [])].filter(Boolean).join('; ')}]: ${sel.reason}`,
  }[sel.mode];
  console.log(`e2e-select: ${note}`);
  if (process.env.VIBEM_GATE_NOTE_FILE) appendFileSync(process.env.VIBEM_GATE_NOTE_FILE, `${note}\n`);
  if (!process.argv.includes('--run')) {
    console.log(JSON.stringify(sel));
    process.exit(0);
  }
  if (sel.mode === 'none') process.exit(0);
  const runs = sel.mode === 'full' ? [[]] : [];
  if (sel.mode === 'subset') {
    if (sel.specs.length) runs.push(sel.specs.map((s) => s.replace(/^e2e\//, '')));
    if (sel.grep) runs.push(['screens.spec.ts', '--grep', sel.grep]);
  }
  let status = 0;
  for (const extra of runs) {
    const r = spawnSync('pnpm', ['-s', 'e2e', ...extra], { stdio: 'inherit' });
    if (r.status !== 0) status = r.status ?? 1;
  }
  process.exit(status);
}
