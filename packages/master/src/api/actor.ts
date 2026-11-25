import type { Principal } from '../auth/routes.js';

/**
 * Audit actor of a request (SPEC §4.11 `events.actor`): `owner`, `controller:global`, `controller:<project id>`,
 * `run:<id>`, `node:<id>`; `system` for anonymous/internal calls.
 */
export function actorOf(principal: Principal | null): string {
  const grant = principal?.grant;
  switch (grant?.kind) {
    case 'owner':
      return 'owner';
    case 'controller':
      return `controller:${grant.project ?? 'global'}`;
    case 'run':
      return `run:${grant.run}`;
    case 'node':
      return `node:${grant.node}`;
    case 'join':
      return 'join';
    default:
      return 'system';
  }
}
