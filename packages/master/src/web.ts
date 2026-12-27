/**
 * The web UI (task 60): the master serves the built SPA (`packages/web/dist`, `/app/web` in the image) on every path
 * outside `/api/`. Files that exist are sent as they are (hashed `assets/*` cached for a year); every other path gets
 * `index.html` so client-side routes (`/projects/x/board`) load on refresh. The UI needs no auth to load: it asks
 * `/api/v1/auth/me` and shows login or setup. No dependency: a few lines of `fs` instead of a static plugin.
 * The build leaves `.br` and `.gz` copies next to the text files of `assets/` (`packages/web/vite.config.ts`, VM-3084);
 * the master picks one by `accept-encoding` and compresses nothing itself.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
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

/**
 * Build id of the served UI (task VM-343): `build-id.json` written by the web build; null without one (sources, an
 * older build). Re-read only when the file changes, so a rebuilt `dist/` is seen without a restart.
 */
export function webBuildReader(root: string | null): () => string | null {
  let cached: { mtime: number; id: string | null } | null = null;
  return () => {
    if (!root) return null;
    const file = join(root, 'build-id.json');
    let mtime: number;
    try {
      mtime = statSync(file).mtimeMs;
    } catch {
      return null;
    }
    if (cached?.mtime === mtime) return cached.id;
    let id: string | null;
    try {
      const raw = (JSON.parse(readFileSync(file, 'utf8')) as { id?: unknown }).id;
      id = typeof raw === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(raw) ? raw : null;
    } catch {
      id = null;
    }
    cached = { mtime, id };
    return id;
  };
}

/** A page address of the web UI: the app answers it. API paths, bundles and files get their own 404 or 400. */
export function isPagePath(path: string, apiPrefix: string): boolean {
  if (path === apiPrefix || path.startsWith(`${apiPrefix}/`) || path.startsWith('/api/')) return false;
  return !path.startsWith('/assets/') && extname(path) === '';
}

/** `index.html` of the UI in `root`, as every client-side route gets it. */
export async function sendWebEntry(root: string, reply: FastifyReply): Promise<FastifyReply> {
  return sendFile(join(resolve(root), 'index.html'), reply, 'no-cache');
}

/** Encodings the web build makes copies in, the preferred one first. */
const COPIES = [
  ['br', '.br'],
  ['gzip', '.gz'],
] as const;

/** Whether an `accept-encoding` header allows `coding`: its own entry decides, else `*`; `q=0` refuses it. */
export function acceptsEncoding(header: string | undefined, coding: string): boolean {
  let any = false;
  for (const entry of (header ?? '').toLowerCase().split(',')) {
    const [name, ...params] = entry.split(';').map((part) => part.trim());
    if (name !== coding && name !== '*') continue;
    const q = params.find((param) => param.startsWith('q='));
    const allowed = q === undefined || Number(q.slice(2)) > 0;
    if (name === coding) return allowed;
    any = allowed;
  }
  return any;
}

/** A hashed bundle: the smallest copy the client takes, else the file itself. Its name changes with its content. */
async function sendAsset(path: string, accept: string | undefined, reply: FastifyReply): Promise<FastifyReply> {
  const copies = COPIES.filter(([, ext]) => existsSync(path + ext));
  // Also on the plain answer: a cache in between must not hand one client's copy to another.
  if (copies.length) reply.header('vary', 'accept-encoding');
  const copy = copies.find(([coding]) => acceptsEncoding(accept, coding));
  if (copy) reply.header('content-encoding', copy[0]);
  return sendFile(path, reply, 'public, max-age=31536000, immutable', copy?.[1]);
}

async function sendFile(path: string, reply: FastifyReply, cache: string, copy = ''): Promise<FastifyReply> {
  const body = await readFile(path + copy);
  return reply
    .header('cache-control', cache)
    .header('x-content-type-options', 'nosniff')
    .type(TYPES[extname(path)] ?? 'application/octet-stream')
    .send(body);
}

export function registerWebUi(app: FastifyInstance, root: string, apiPrefix: string): void {
  const base = resolve(root);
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
          return rel.startsWith('/assets/')
            ? await sendAsset(file, request.headers['accept-encoding'], reply)
            : await sendFile(file, reply, 'no-cache');
        }
      } catch {
        // not a file: fall through to the SPA entry
      }
      // A missing asset is a real 404 (a stale tab asking for an old bundle must not get HTML back).
      if (rel.startsWith('/assets/') || extname(rel) !== '') {
        return reply.code(404).send({ error: { code: 'not_found', message: 'no such file' } });
      }
    }
    return sendWebEntry(base, reply);
  });
  // The PWA share target (task VM-1780) POSTs to /share; the service worker takes it. One that reaches the master (no
  // worker controls the page yet) is not kept: the body is drained unread and the app's sheet says to share again.
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_request, payload, done) => {
      payload.on('error', () => undefined);
      payload.on('end', () => done(null, undefined));
      payload.resume();
    });
    scope.post('/share', async (_request, reply) => reply.redirect('/share?failed=no-worker', 303));
  });
}
