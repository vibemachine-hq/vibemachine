/**
 * Typed HTTP client for the master API (full variant): the zod-free core of `core.ts` plus optional response
 * validation against the route's zod schema (`validateResponses`).
 */
import { routes } from '../api/routes.js';
import { createClientCore, type ClientOptions, type ResponseValidator, type VibemClient } from './core.js';

export * from './core.js';

const validateWithSchema: ResponseValidator = (operationId, data) => {
  const parsed = routes[operationId].response.safeParse(data);
  return parsed.success ? { success: true, data: parsed.data } : { success: false, issues: parsed.error.issues };
};

/** Creates a typed API client. */
export function createClient(options: ClientOptions): VibemClient {
  return createClientCore(options, options.validateResponses ? validateWithSchema : undefined);
}
