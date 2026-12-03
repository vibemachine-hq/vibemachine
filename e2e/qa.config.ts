/**
 * Click-through QA (task 373): the e2e setup (a seeded throwaway master per worker, `fixtures.ts`) with `*.qa.ts`
 * specs, one test per screen over VIBEM_TEST_WORKERS workers (task VM-530); `qa-merge.ts` joins the per-screen results.
 * Not part of the gate.
 */
import { defineConfig } from '@playwright/test';
import base from './playwright.config.js';

export default defineConfig({ ...base, testMatch: '*.qa.ts', globalTeardown: './qa-merge.ts' });
