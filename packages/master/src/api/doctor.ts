import { routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { DoctorService } from '../doctor/index.js';
import { actorOf } from './actor.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `/doctor` (SPEC §17.37, task VM-121): the last self-test report; run it now. */
export function registerDoctorRoutes(api: FastifyInstance, deps: RegisterDeps, doctor: DoctorService): void {
  registerRoute(api, routes.getDoctor, deps, () => doctor.state());
  registerRoute(api, routes.runDoctor, deps, ({ principal }) => doctor.run('manual', actorOf(principal)));
}
