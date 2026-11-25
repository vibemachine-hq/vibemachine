import { routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { TranscriptService } from '../transcripts/index.js';
import type { UsageService } from '../usage/index.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** Run routes implemented so far: the transcript (task 39). The rest of `/runs` arrives with task 42. */
export function registerRunRoutes(api: FastifyInstance, deps: RegisterDeps, transcripts: TranscriptService): void {
  registerRoute(api, routes.getRunTranscript, deps, ({ params, query }) =>
    transcripts.read(params.id, {
      ...(query.format ? { format: query.format } : {}),
      ...(query.after_seq !== undefined ? { afterSeq: query.after_seq } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    }),
  );
}

/** `GET /usage` (SPEC §17.8, task 157). */
export function registerUsageRoutes(api: FastifyInstance, deps: RegisterDeps, usage: UsageService): void {
  registerRoute(api, routes.getUsage, deps, ({ query }) => usage.report(query));
}
