#!/usr/bin/env node
import { isAdminCommand, runAdmin } from './admin.js';
import { EnvError, loadEnv } from './env.js';
import { MasterLockError } from './lock.js';
import { MasterKeyError } from './secrets/index.js';
import { installShutdown, startMaster } from './server.js';

// `vibem-master <admin command>` (task 264): local admin against the configured database, then exit.
if (isAdminCommand(process.argv[2])) {
  const readStdin = async (): Promise<string> => {
    if (process.stdin.isTTY) process.stderr.write('new owner password (input is visible; prefer a pipe): ');
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(chunk as Buffer);
      if (process.stdin.isTTY && Buffer.concat(chunks).includes(10)) break;
    }
    return Buffer.concat(chunks).toString('utf8');
  };
  process.exit(
    await runAdmin(process.argv.slice(2), {
      readStdin,
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
      env: process.env,
    }),
  );
}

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
