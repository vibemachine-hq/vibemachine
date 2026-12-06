// Runs the VM-823 harness replay with the root config's source conditions (not part of `pnpm test`).
import { defineConfig } from 'vitest/config';
import root from '../../../vitest.config.ts';

export default defineConfig({
  ...root,
  root: new URL('../../..', import.meta.url).pathname,
  test: { ...root.test, include: ['docs/research/vm-823/*.test.ts'] },
});
