/**
 * UI e2e suite (task 73, ROADMAP M4 acceptance): every M4 screen at 1280 px and 390 px against a throwaway master
 * seeded with demo data (`scripts/seed-ui.mjs`: long Cyrillic names, every inbox kind, live and ended runs).
 * Run: `pnpm e2e` (needs `pnpm build`). Screenshots go to `$VIBEM_E2E_SHOTS` (default
 * /var/tmp/VibeMachine-shots/e2e), never into git. Headless Chromium on the Pi; one worker (shared host).
 * `VIBEM_E2E_SCHEME=dark` runs everything in the dark theme (design audits, task 372; pair it with another
 * `VIBEM_E2E_SHOTS` directory).
 */
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  globalSetup: './global-setup.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30_000,
  expect: { timeout: 8_000 },
  reporter: [['list']],
  outputDir: '/var/tmp/VibeMachine-shots/e2e-results',
  use: {
    headless: true,
    storageState: '/var/tmp/vibem-e2e-state.json',
    trace: 'off',
    colorScheme: process.env.VIBEM_E2E_SCHEME === 'dark' ? 'dark' : 'light',
  },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1280, height: 860 } } },
    { name: 'phone', use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  ],
});
