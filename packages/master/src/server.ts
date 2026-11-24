import { mkdir } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import type { MasterEnv } from './env.js';
import { createLogger } from './logger.js';
import { Redactor } from './redact.js';

export interface RunningMaster {
  app: FastifyInstance;
  /** Address the server listens on, e.g. http://127.0.0.1:3100 */
  url: string;
  close: () => Promise<void>;
}

/** Starts the master: data dir, logger, HTTP server. */
export async function startMaster(env: MasterEnv, redactor = new Redactor()): Promise<RunningMaster> {
  const logger = createLogger({ level: env.logLevel, redactor });
  await mkdir(env.dataDir, { recursive: true });
  const app = await buildApp({ env, logger });
  const url = await app.listen({ port: env.port, host: env.host });
  logger.info({ role: env.role, dataDir: env.dataDir, url }, 'master started');
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= app.close());
  return { app, url, close };
}

/** Closes on SIGTERM/SIGINT; exits non-zero if graceful shutdown takes longer than the timeout. */
export function installShutdown(master: RunningMaster, timeoutMs: number, exit = process.exit): void {
  const onSignal = (signal: NodeJS.Signals) => {
    master.app.log.info({ signal }, 'shutting down');
    const timer = setTimeout(() => {
      master.app.log.error({ timeoutMs }, 'graceful shutdown timed out');
      exit(1);
    }, timeoutMs);
    timer.unref();
    master.close().then(
      () => exit(0),
      (err: unknown) => {
        master.app.log.error({ err }, 'shutdown failed');
        exit(1);
      },
    );
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
}
