import { API_PREFIX, PROTOCOL_VERSION, VERSION } from '@vibem/shared';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import type { MasterEnv } from './env.js';
import { installErrorHandlers } from './errors.js';

export interface AppDeps {
  env: MasterEnv;
  logger: FastifyBaseLogger;
  /** Injectable clock for tests. */
  now?: () => number;
}

export interface HealthResponse {
  status: 'ok';
  role: MasterEnv['role'];
  uptime_s: number;
}

export interface VersionResponse {
  version: string;
  proto: number;
  node: string;
}

/** Builds the master HTTP app without listening, so tests can use `app.inject`. */
export async function buildApp({ env, logger, now = Date.now }: AppDeps): Promise<FastifyInstance> {
  const startedAt = now();
  const app = Fastify({
    loggerInstance: logger,
    trustProxy: false,
    bodyLimit: 5 * 1024 * 1024,
  });
  installErrorHandlers(app);

  await app.register(
    async (api) => {
      api.get('/health', async (): Promise<HealthResponse> => ({
        status: 'ok',
        role: env.role,
        uptime_s: Math.floor((now() - startedAt) / 1000),
      }));
      api.get('/version', async (): Promise<VersionResponse> => ({
        version: VERSION,
        proto: PROTOCOL_VERSION,
        node: process.version,
      }));
    },
    { prefix: API_PREFIX },
  );

  return app;
}
