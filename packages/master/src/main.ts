#!/usr/bin/env node
import { masterInvocation, runAdmin, unknownCommandMessage } from './admin.js';
import { EnvError, loadEnv } from './env.js';
import { MasterLockError } from './lock.js';
import { MasterKeyError } from './secrets/index.js';
import { installRejectionLog, installShutdown, startMaster } from './server.js';

// A typo (`vibem-master reset-pasword`) prints usage instead of starting a second master (task 275).
if (masterInvocation(process.argv[2]) === 'unknown') {
  process.stderr.write(`${unknownCommandMessage(process.argv[2]!)}\n`);
  process.exit(64);
}

// `vibem-master <admin command>` (task 264): local admin against the configured database, then exit.
if (masterInvocation(process.argv[2]) === 'admin') {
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
  installRejectionLog(master.app.log);
  installShutdown(master, env.shutdownTimeoutMs);
} catch (err) {
  if (err instanceof EnvError || err instanceof MasterKeyError || err instanceof MasterLockError) {
    console.error(err.message);
    process.exit(2);
  }
  console.error(err);
  process.exit(1);
}
