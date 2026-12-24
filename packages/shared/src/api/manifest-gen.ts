// Renders `manifest.ts` from the route registry (task 227). Run `VIBEM_UPDATE_MANIFEST=1 pnpm vitest run
// packages/shared/src/api/manifest.test.ts` after changing routes; the test fails while the file is stale.
import type { RouteDef } from './route.js';

export function renderRouteManifest(routes: Readonly<Record<string, RouteDef>>): string {
  const lines = Object.values(routes).map(
    (r) =>
      `  ${r.operationId}: { operationId: '${r.operationId}', method: '${r.method}', path: '${r.path}', body: ${r.body !== undefined}${r.ifMatch ? ', ifMatch: true' : ''}${r.deprecated ? `, deprecated: ${JSON.stringify(r.deprecated)}` : ''} },`,
  );
  return `// GENERATED from routes.ts by manifest-gen.ts (task 227) — do not edit; see manifest.test.ts.
// Method and path of every operation without zod, so light clients (the vibem CLI) start fast.
import type { Deprecation } from '../deprecation.js';
import type { HttpMethod } from './route.js';
import type { OperationId } from './routes.js';

export interface RouteMeta {
  operationId: string;
  method: HttpMethod;
  path: string;
  /** The operation takes a JSON body. */
  body: boolean;
  /** The write checks \`If-Match\` (VM-2948); any other write refuses it. */
  ifMatch?: true;
  /** Deprecated (task VM-862): the CLI warns before calling it. */
  deprecated?: Deprecation;
}

export const ROUTE_MANIFEST: Readonly<Record<OperationId, RouteMeta>> = {
${lines.join('\n')}
};
`;
}
