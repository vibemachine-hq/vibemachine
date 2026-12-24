import { NODE_EXEC_TAIL_MAX } from '@vibem/shared';
import { expect, it } from 'vitest';
import { ExecOutput } from './exec-output.js';

function output() {
  const log: string[] = [];
  const out = new ExecOutput(
    (l) => void log.push(l),
    (t) => t.replaceAll('one\ntwo', '***').replaceAll('hunter2', '***'),
  );
  return { log, out };
}

it('joins the pieces of a line per stream before it redacts and splits it', () => {
  const { log, out } = output();
  out.add('stdout', ['first', `${'x'.repeat(5000)}hun`], true);
  out.add('stderr', ['between']);
  out.add('stdout', ['ter2', 'last']);
  out.end();
  expect(log.map((l) => l.replace(/x{9,}/, (x) => String(x.length)))).toEqual([
    'out| first',
    'err| between',
    'out| 3995',
    'out| 1005***',
    'out| last',
  ]);
  expect(out.tail('stdout')).toBe(`first\n${'x'.repeat(5000)}***\nlast\n`);
  expect(out.tail('stderr')).toBe('between\n');
});

it('a line whose rest never comes is left out', () => {
  const { log, out } = output();
  out.add('stdout', ['hun'], true);
  out.end();
  expect(log).toEqual(['out| … (a long line did not arrive whole)']);
});

it('the tail keeps its size and redacts a value of several lines at its start', () => {
  const { out } = output();
  for (let i = 0; i < 2000; i++) out.add('stdout', ['y'.repeat(99)]);
  out.add('stdout', ['one', 'two', 'z'.repeat(NODE_EXEC_TAIL_MAX - 5)]);
  expect(out.tail('stdout')).toHaveLength(NODE_EXEC_TAIL_MAX);
  expect(out.tail('stdout')).toMatch(/^\*\*\*\nz+\n$/);
});
