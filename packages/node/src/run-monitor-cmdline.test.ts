// VM-1302 (found by the VM-1223 bug hunt): PROC_SCRIPT prints each process's cmdline with NULs turned into spaces but
// newlines kept; parseProcSnapshot treats any line starting with `--` as a section marker. A process whose argument
// has a line starting with `--` (an SQL comment in `psql -c`, a multi-line `bash -c` script) switches the parser to
// an unknown section: every later process — and the listening ports' owners — disappear from the run monitor.
import { expect, it } from 'vitest';
import { PROC_SCRIPT, parseProcSnapshot } from './run-monitor.js';

const stat = (pid: number, ppid: number, comm: string) =>
  `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1 4194560 100 0 0 0 10 5 0 0 20 0 1 0 1000 1000000 200`;

it('a cmdline with a line starting with -- does not hide the processes after it', () => {
  const text = [
    '--procs',
    `1\t${stat(1, 0, 'init')}\t1000\t\t/sbin/init`,
    `40\t${stat(40, 1, 'psql')}\t2000\t\tpsql -c SELECT 1;`,
    '-- check the migration',
    `41\t${stat(41, 1, 'node')}\t50000\t[777]\tnode server.js`,
    '--uptime',
    '1234.5 100.0',
    '--tcp',
    '  0: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 777 1 0000000000000000 100 0 0 10 0',
  ].join('\n');
  const snap = parseProcSnapshot(text);
  expect(snap.procs.map((p) => p.pid)).toEqual([1, 40, 41]);
  // The line belongs to psql's command line.
  expect(snap.procs[1]?.cmd).toBe('psql -c SELECT 1; -- check the migration');
  expect(snap.listening.map((l) => l.port)).toEqual([3000]);
});

it('the script prints one line per process: newlines and tabs in arguments become spaces', () => {
  expect(PROC_SCRIPT).toContain('tr "\\000\\n\\r\\t" "    "');
});
