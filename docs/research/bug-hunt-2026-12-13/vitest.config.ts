// VM-1721 bug hunt: runs the reproduction tests kept next to the report (they import product code and the
// test helpers of packages/master/test, but live outside packages/ because the research run changes no product code).
//   pnpm vitest run -c docs/research/bug-hunt-2026-12-13/vitest.config.ts [file]
// A reproduction test FAILS while the bug is there (it asserts the correct behaviour).
import { defineConfig } from 'vitest/config';
import base from '../../../vitest.config.ts';

export default defineConfig({
  ...base,
  root: new URL('../../../', import.meta.url).pathname,
  // No chunk projects of the base config (they would run every repro file once per chunk).
  test: { ...base.test, projects: undefined, include: ['docs/research/bug-hunt-2026-12-13/repro/**/*.test.ts'] },
});
