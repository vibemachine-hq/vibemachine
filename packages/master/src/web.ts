/**
 * The web UI (task 60): the master serves the built SPA (`packages/web/dist`, `/app/web` in the image) on every path
 * outside `/api/`. Files that exist are sent as they are (hashed `assets/*` cached for a year); every other path gets
 * `index.html` so client-side routes (`/projects/x/board`) load on refresh. The UI needs no auth to load: it asks
 * `/api/v1/auth/me` and shows login or setup. No dependency: a few lines of `fs` instead of a static plugin.
 */
import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyReply } from 'fastify';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * Where the built UI is: `VIBEM_WEB_DIR`, else `/app/web` (image), else the monorepo's `packages/web/dist` next to
 * this package. Null when none has an `index.html` (API-only master; `/` then answers 404).
 */
export function findWebRoot(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    env.VIBEM_WEB_DIR?.trim(),
    '/app/web',
    resolve(here, '..', '..', 'web', 'dist'), // packages/master/{dist,src} → packages/web/dist
  ].filter((d): d is string => !!d);
  return candidates.find((d) => existsSync(join(d, 'index.html'))) ?? null;
}

export function registerWebUi(app: FastifyInstance, root: string, apiPrefix: string): void {
  const base = resolve(root);
  const send = async (path: string, reply: FastifyReply, cache: string) => {
    const body = await readFile(path);
    return reply
      .header('cache-control', cache)
      .header('x-content-type-options', 'nosniff')
      .type(TYPES[extname(path)] ?? 'application/octet-stream')
      .send(body);
  };
  app.get('/*', async (request, reply) => {
    const url = request.url.split('?')[0] ?? '/';
    if (url === apiPrefix || url.startsWith(`${apiPrefix}/`) || url.startsWith('/api/')) {
      return reply.code(404).send({ error: { code: 'not_found', message: `no route ${request.method} ${url}` } });
    }
    let rel: string;
    try {
      rel = decodeURIComponent(url);
    } catch {
      return reply.code(400).send({ error: { code: 'bad_request', message: 'malformed path' } });
    }
    const file = normalize(join(base, rel));
    if ((file === base || file.startsWith(base + sep)) && file !== base) {
      try {
        if (statSync(file).isFile()) {
          const immutable = rel.startsWith('/assets/');
          return await send(file, reply, immutable ? 'public, max-age=31536000, immutable' : 'no-cache');
        }
      } catch {
        // not a file: fall through to the SPA entry
      }
      // A missing asset is a real 404 (a stale tab asking for an old bundle must not get HTML back).
      if (rel.startsWith('/assets/') || extname(rel) !== '') {
        return reply.code(404).send({ error: { code: 'not_found', message: 'no such file' } });
      }
    }
    return send(join(base, 'index.html'), reply, 'no-cache');
  });
}
