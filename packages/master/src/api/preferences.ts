import { routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { PreferencesService } from '../preferences/service.js';
import { actorOf } from './actor.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `GET|PATCH /preferences` (owner, SPEC §17.39, task 539). */
export function registerPreferencesRoutes(api: FastifyInstance, deps: RegisterDeps, prefs: PreferencesService): void {
  registerRoute(api, routes.getPreferences, deps, () => prefs.get());
  registerRoute(api, routes.patchPreferences, deps, ({ body, principal, ifMatch }) =>
    prefs.patch(body, actorOf(principal), ifMatch),
  );
}
