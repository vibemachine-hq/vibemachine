// VM-2178: environment for the hunt helpers (imported before them: ESM evaluates imports in order).
import { mkdirSync } from 'node:fs';
process.env.HUNT_CHROME ??= `${process.env.PLAYWRIGHT_BROWSERS_PATH}/chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell`;
process.env.HUNT_SHOTS ??= new URL('./shots', import.meta.url).pathname;
mkdirSync(process.env.HUNT_SHOTS, { recursive: true });
