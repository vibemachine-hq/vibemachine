/** Click-through QA (task 373): the e2e setup (seeded throwaway master) with `*.qa.ts` specs; not part of the gate. */
import { defineConfig } from '@playwright/test';
import base from './playwright.config.js';

export default defineConfig({ ...base, testMatch: '*.qa.ts' });
