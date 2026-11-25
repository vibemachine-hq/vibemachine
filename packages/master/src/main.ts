#!/usr/bin/env node
import { EnvError, loadEnv } from './env.js';
import { MasterLockError } from './lock.js';
import { MasterKeyError } from './secrets/index.js';
import { installShutdown, startMaster } from './server.js';

try {
  const env = loadEnv();
  const master = await startMaster(env);
  installShutdown(master, env.shutdownTimeoutMs);
} catch (err) {
  if (err instanceof EnvError || err instanceof MasterKeyError || err instanceof MasterLockError) {
    console.error(err.message);
    process.exit(2);
  }
  console.error(err);
  process.exit(1);
}
