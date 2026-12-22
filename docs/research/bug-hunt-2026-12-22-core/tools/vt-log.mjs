// VM-2222: vt-log.mjs <vitest json> <console output> <exit code> <file>...: splits one vitest run into a log per test
// file (/tmp/hunt/logs/<file>.log, read by file.mjs) and prints a short result per file.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { stripVTControlCharacters as strip } from 'node:util';
const [json, out, rc, ...files] = process.argv.slice(2);
const text = strip(readFileSync(out, 'utf8'));
let results = [];
try {
  results = JSON.parse(readFileSync(json, 'utf8')).testResults ?? [];
} catch {
  /* the run ended before the report was written: every file shows the console output instead */
}
const lines = Number(process.env.VT_LINES ?? 45);
for (const file of files) {
  const log = `/tmp/hunt/logs/${basename(file).replace(/\.test\.(ts|tsx|mjs)$/, '')}.log`;
  const r = results.find((x) => resolve(x.name) === resolve(file));
  // The console block of this file: the diff and the code frame of each failure.
  const blocks = text.split(/\n(?= FAIL {2})/).slice(1).filter((b) => b.startsWith(` FAIL  ${file}`));
  const body = [`RUN  ${file}`, ''];
  let status = 'not run';
  if (r) {
    const n = (s) => r.assertionResults.filter((a) => a.status === s).length;
    for (const a of r.assertionResults) body.push(` ${a.status === 'passed' ? '✓' : a.status === 'failed' ? '×' : '-'} ${a.fullName}`);
    if (r.message) body.push('', strip(r.message));
    for (const b of blocks) body.push('', b.split(/\n(?: Test Files|⎯+ Unhandled)/)[0].trimEnd());
    if (!blocks.length)
      for (const a of r.assertionResults) for (const m of a.failureMessages ?? []) body.push('', ` FAIL  ${a.fullName}`, strip(m));
    const unhandled = text.includes('Unhandled') ? text.slice(text.search(/⎯+ Unhandled/)) : '';
    if (unhandled.includes(file) || (unhandled && files.length === 1)) body.push('', unhandled.split('\n Test Files')[0]);
    const parts = [n('failed') && `${n('failed')} failed`, n('passed') && `${n('passed')} passed`].filter(Boolean).join(' | ');
    status = r.status === 'passed' ? 'pass' : 'fail';
    body.push('', `      Tests  ${parts || 'no tests'} (${r.assertionResults.length})`, `   Duration  ${((r.endTime - r.startTime) / 1000).toFixed(2)}s`);
  } else body.push(existsSync(file) ? text : `no such file: ${file}`);
  writeFileSync(log, body.join('\n') + '\n');
  console.log(`=== ${file}  ${status}  (vitest exit ${rc})  log=${log}`);
  console.log(body.join('\n').split('\n').slice(-lines).join('\n'));
}
