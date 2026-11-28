#!/usr/bin/env node
import { probeMain } from './probe/main.js';

const stopSignal = new Promise<void>((resolve) => {
  process.once('SIGTERM', () => resolve());
  process.once('SIGINT', () => resolve());
});
process.exitCode = await probeMain({
  env: process.env,
  err: (l) => process.stderr.write(`${l}\n`),
  stopSignal,
});
process.exit();
