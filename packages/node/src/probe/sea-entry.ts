/**
 * Entry of the bundled probe (task 504): one CommonJS file for a Node single executable application — no top-level
 * await, only built-in modules at runtime (everything else is bundled).
 */
import { probeMain } from './main.js';

const stopSignal = new Promise<void>((resolve) => {
  process.once('SIGTERM', () => resolve());
  process.once('SIGINT', () => resolve());
});
probeMain({ env: process.env, err: (l) => process.stderr.write(`${l}\n`), stopSignal }).then(
  (code) => process.exit(code),
  (err: unknown) => {
    process.stderr.write(`vibem-probe: ${err instanceof Error ? err.stack : String(err)}\n`);
    process.exit(1);
  },
);
