import { createReadStream } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { EventBus } from '../events/index.js';
import type { NodeImageBootstrapper } from '../registry/build-script.js';

/**
 * The public endpoints of the owner's node image build line (task VM-292), outside `/api` like the provisioning
 * bootstrap: `GET /bootstrap/build-node-image/<token>` (the script; a refusal script for a bad token) and
 * `GET /bootstrap/build-node-image/<token>/source.tar.gz` (the master's build context, live token only; audited).
 */
export function registerBuildScriptRoutes(
  app: FastifyInstance,
  bootstrapper: () => NodeImageBootstrapper | undefined,
  sourceTarball: () => string | null,
  events?: EventBus,
): void {
  const noStore = { 'cache-control': 'no-store' };
  // A wildcard, not `:token`: the signed token is longer than Fastify's parameter limit (100).
  app.get<{ Params: { '*': string } }>('/bootstrap/build-node-image/*', async (request, reply) => {
    const rest = request.params['*'];
    const source = rest.endsWith('/source.tar.gz');
    const token = source ? rest.slice(0, -'/source.tar.gz'.length) : rest;
    if (!source) {
      const b = bootstrapper();
      const script = b
        ? b.script(token, request.headers.host)
        : "#!/bin/sh\necho 'vibemachine: this master has no built-in registry' >&2\nexit 1\n";
      return reply.headers(noStore).type('text/x-shellscript; charset=utf-8').send(script);
    }
    const b = bootstrapper();
    if (!b || !b.sourceAllowed(token)) {
      return reply.code(401).headers(noStore).type('text/plain').send('a live build token is required\n');
    }
    const path = sourceTarball();
    if (!path) return reply.code(404).headers(noStore).type('text/plain').send('this master has no build context\n');
    events?.publish({
      type: 'registry.build_source_served',
      actor: 'system',
      summary: 'node image build context sent to a machine running the build line',
      data: {},
    });
    return reply
      .headers({ ...noStore, 'content-disposition': 'attachment; filename="vibem-node-source.tar.gz"' })
      .type('application/gzip')
      .send(createReadStream(path));
  });
}
