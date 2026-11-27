/**
 * JUnit XML reports (task 377): a small tag scanner — no DOM, so it runs in tests and never executes or fetches
 * anything from the report. Understands `<testsuites>` / `<testsuite>` / `<testcase>` with `<failure>`, `<error>`,
 * `<skipped>` children (pytest, vitest, Playwright, JUnit, Go's go-junit-report all write this shape).
 */

export interface JunitFailure {
  suite: string;
  name: string;
  classname: string;
  message: string;
  /** Failure body (stack trace / assertion text), trimmed. */
  detail: string;
  /** `file:line` when the testcase carries `file`/`line` attributes, else ''. */
  location: string;
  kind: 'failure' | 'error';
}

export interface JunitSuite {
  name: string;
  passed: number;
  failed: number;
  skipped: number;
  /** Seconds, or null when the report has no time. */
  time: number | null;
}

export interface JunitReport {
  suites: JunitSuite[];
  passed: number;
  failed: number;
  skipped: number;
  failures: JunitFailure[];
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

function attrs(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of raw.matchAll(/([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
    out[m[1]!] = decode(m[3] ?? m[4] ?? '');
  }
  return out;
}

interface Case {
  name: string;
  classname: string;
  location: string;
  time: number | null;
  outcome: 'passed' | 'failed' | 'skipped';
  failure: JunitFailure | null;
}

/** Parses a JUnit XML document; null when it contains no `<testsuite>`/`<testcase>` at all. */
export function parseJunit(xml: string): JunitReport | null {
  const tokens =
    /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([\w:.-]+)([^>]*?)(\/?)>/gi;
  const suites: { name: string; time: number | null; cases: Case[] }[] = [];
  const stack: string[] = [];
  let suite: (typeof suites)[number] | null = null;
  let tc: Case | null = null;
  let body: { text: string; failure: JunitFailure } | null = null;
  let last = 0;
  const text = (s: string) => {
    if (body) body.text += s;
  };
  for (const m of xml.matchAll(tokens)) {
    text(decode(xml.slice(last, m.index)));
    last = m.index + m[0].length;
    if (m[1] !== undefined) {
      text(m[1]);
      continue;
    }
    const tag = m[3]?.toLowerCase();
    if (!tag) continue;
    const closing = m[2] === '/';
    const selfClosing = m[5] === '/';
    if (closing) {
      if (tag === 'testsuite') suite = null;
      else if (tag === 'testcase' && tc) {
        suite?.cases.push(tc);
        tc = null;
      } else if ((tag === 'failure' || tag === 'error') && body) {
        body.failure.detail = body.text.trim();
        body = null;
      }
      stack.pop();
      continue;
    }
    const a = attrs(m[4] ?? '');
    if (tag === 'testsuite') {
      suite = { name: a.name || `suite ${suites.length + 1}`, time: num(a.time), cases: [] };
      suites.push(suite);
    } else if (tag === 'testcase') {
      if (!suite) {
        suite = { name: a.classname || 'tests', time: null, cases: [] };
        suites.push(suite);
      }
      const location = a.file ? (a.line ? `${a.file}:${a.line}` : a.file) : '';
      tc = {
        name: a.name ?? '',
        classname: a.classname ?? '',
        location,
        time: num(a.time),
        outcome: 'passed',
        failure: null,
      };
      if (selfClosing) {
        suite.cases.push(tc);
        tc = null;
      }
    } else if ((tag === 'failure' || tag === 'error') && tc) {
      tc.outcome = 'failed';
      tc.failure = {
        suite: suite?.name ?? '',
        name: tc.name,
        classname: tc.classname,
        message: a.message ?? '',
        detail: '',
        location: tc.location,
        kind: tag,
      };
      if (!selfClosing) body = { text: '', failure: tc.failure };
    } else if (tag === 'skipped' && tc && tc.outcome !== 'failed') {
      tc.outcome = 'skipped';
    }
    if (!selfClosing) stack.push(tag);
  }
  if (suites.length === 0) return null;
  const out: JunitReport = { suites: [], passed: 0, failed: 0, skipped: 0, failures: [] };
  for (const s of suites) {
    const count = (o: Case['outcome']) => s.cases.filter((c) => c.outcome === o).length;
    const row: JunitSuite = {
      name: s.name,
      passed: count('passed'),
      failed: count('failed'),
      skipped: count('skipped'),
      time: s.time ?? sumTime(s.cases),
    };
    // Wrapper suites (`<testsuites><testsuite name="root">` with no own cases) do not get a row.
    if (s.cases.length === 0) continue;
    out.suites.push(row);
    out.passed += row.passed;
    out.failed += row.failed;
    out.skipped += row.skipped;
    for (const c of s.cases) if (c.failure) out.failures.push(c.failure);
  }
  return out;
}

function num(v: string | undefined): number | null {
  if (v === undefined || v.trim() === '') return null;
  const n = Number(v.replace(/,/g, ''));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function sumTime(cases: Case[]): number | null {
  const times = cases.map((c) => c.time).filter((t): t is number => t !== null);
  return times.length ? times.reduce((a, b) => a + b, 0) : null;
}

/** `1m 48s`, `12.3s`, `0.2s`, `1h 02m`. */
export function testTime(sec: number | null): string {
  if (sec === null) return '—';
  if (sec < 60) return `${sec < 10 ? Math.round(sec * 10) / 10 : Math.round(sec)}s`;
  const total = Math.round(sec);
  const m = Math.floor(total / 60);
  if (m < 60) return `${m}m ${String(total % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}
