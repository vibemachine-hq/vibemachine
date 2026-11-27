// JUnit report parsing for the run Artifacts tab (task 377).
import { describe, expect, it } from 'vitest';
import { parseJunit, testTime } from './junit.js';

const XML = `<?xml version="1.0" encoding="UTF-8"?>
<!-- generated -->
<testsuites name="all" tests="6">
  <testsuite name="unit" tests="3" time="108.2">
    <testcase name="adds" classname="math" time="0.01"/>
    <testcase name="subtracts &amp; rounds" classname="math" time="0.02"></testcase>
    <testcase name="later" classname="math"><skipped message="todo"/></testcase>
  </testsuite>
  <testsuite name="hardware-emulated">
    <testcase name="test_rockbox_db_rebuild_after_eject" classname="tests.hardware" file="tests/hardware/test_rockbox.py" line="212" time="1.5">
      <failure message="AssertionError: database_idx.tcd size 0 (expected &gt; 0)" type="AssertionError"><![CDATA[assert 0 > 0
 where 0 = size('<db>')]]></failure>
    </testcase>
    <testcase name="boots" classname="tests.hardware" time="2"/>
    <testcase name="crashes" classname="tests.hardware"><error message="segfault">core dumped</error></testcase>
  </testsuite>
</testsuites>`;

describe('parseJunit', () => {
  it('counts per suite and in total, keeps failures with message, body and location', () => {
    const r = parseJunit(XML)!;
    expect(r.suites).toEqual([
      { name: 'unit', passed: 2, failed: 0, skipped: 1, time: 108.2 },
      { name: 'hardware-emulated', passed: 1, failed: 2, skipped: 0, time: 3.5 },
    ]);
    expect([r.passed, r.failed, r.skipped]).toEqual([3, 2, 1]);
    expect(r.failures[0]).toEqual({
      suite: 'hardware-emulated',
      name: 'test_rockbox_db_rebuild_after_eject',
      classname: 'tests.hardware',
      message: 'AssertionError: database_idx.tcd size 0 (expected > 0)',
      detail: "assert 0 > 0\n where 0 = size('<db>')",
      location: 'tests/hardware/test_rockbox.py:212',
      kind: 'failure',
    });
    expect(r.failures[1]).toMatchObject({ name: 'crashes', kind: 'error', detail: 'core dumped', location: '' });
  });

  it('a bare <testsuite> root and a report without suites', () => {
    const r = parseJunit('<testsuite name="vitest"><testcase name="a"/><testcase name="b"/></testsuite>')!;
    expect(r.suites).toEqual([{ name: 'vitest', passed: 2, failed: 0, skipped: 0, time: null }]);
    expect(parseJunit('<html><body>not a report</body></html>')).toBeNull();
    expect(parseJunit('')).toBeNull();
  });
});

describe('testTime', () => {
  it('formats seconds like the mockup', () => {
    expect(testTime(null)).toBe('—');
    expect(testTime(0.24)).toBe('0.2s');
    expect(testTime(12.4)).toBe('12s');
    expect(testTime(108.2)).toBe('1m 48s');
    expect(testTime(119.7)).toBe('2m 00s');
    expect(testTime(3725)).toBe('1h 02m');
  });
});
