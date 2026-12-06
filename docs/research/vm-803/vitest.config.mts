// Runs the VM-803 rights probe with the root config's source conditions (not part of `pnpm test`).
import { defineConfig } from 'vitest/config';
import root from '../../../vitest.config.ts';

export default defineConfig({
  ...root,
  root: new URL('../../..', import.meta.url).pathname,
  test: { ...root.test, include: ['docs/research/vm-803/*.test.ts'] },
});
