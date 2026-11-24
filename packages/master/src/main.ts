#!/usr/bin/env node
import { EnvError, loadEnv } from './env.js';
import { installShutdown, startMaster } from './server.js';

try {
  const env = loadEnv();
  const master = await startMaster(env);
  installShutdown(master, env.shutdownTimeoutMs);
} catch (err) {
  if (err instanceof EnvError) {
    console.error(err.message);
    process.exit(2);
  }
  console.error(err);
  process.exit(1);
}
