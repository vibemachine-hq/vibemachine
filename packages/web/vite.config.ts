import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/**
 * Build id of the web bundle (task VM-343): unique per `vite build` (`VIBEM_WEB_BUILD_ID` overrides). It is compiled
 * into the bundle (`import.meta.env.VIBEM_WEB_BUILD`), written to `dist/build-id.json` (the master serves it on
 * `GET /api/v1/health` as `web_build`) and stamped into `dist/sw.js`, so every build ships a new service worker.
 * The page compares its own id with the master's and reloads itself when they differ (`src/lib/update.ts`).
 */
function buildId(): string {
  const fixed = process.env.VIBEM_WEB_BUILD_ID?.trim();
  if (fixed) return fixed;
  const commit = (process.env.VIBEM_BUILD_COMMIT ?? '').trim().slice(0, 12);
  return `${/^[0-9a-f]{7,12}$/.test(commit) ? `${commit}-` : ''}${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
}

function buildStamp(id: string): Plugin {
  let outDir = 'dist';
  return {
    name: 'vibem-build-stamp',
    apply: 'build',
    configResolved(config) {
      outDir = join(config.root, config.build.outDir);
    },
    writeBundle() {
      writeFileSync(join(outDir, 'build-id.json'), `${JSON.stringify({ id })}\n`);
      const sw = join(outDir, 'sw.js');
      const src = readFileSync(sw, 'utf8');
      if (!src.includes('__VIBEM_WEB_BUILD__')) throw new Error('sw.js lost its __VIBEM_WEB_BUILD__ placeholder');
      writeFileSync(sw, src.replaceAll('__VIBEM_WEB_BUILD__', id));
    },
  };
}

/**
 * Licence notices for Settings › About (task VM-26): `dist/about/LICENSE.txt` and `THIRD_PARTY.txt` (the repo's files,
 * served as plain text) and `dist/about/licenses.json` `{total, by_license}` — the production packages the build
 * bundles per licence, from `pnpm licenses list --prod`. Missing files or no pnpm only leave them out (with a warning):
 * the page then shows the notice without counts.
 */
function aboutFiles(): Plugin {
  let outDir = 'dist';
  let root = '.';
  return {
    name: 'vibem-about-files',
    apply: 'build',
    configResolved(config) {
      root = join(config.root, '..', '..');
      outDir = join(config.root, config.build.outDir);
    },
    writeBundle() {
      const dir = join(outDir, 'about');
      mkdirSync(dir, { recursive: true });
      for (const [from, to] of [
        ['LICENSE', 'LICENSE.txt'],
        ['THIRD_PARTY.md', 'THIRD_PARTY.txt'],
      ] as const) {
        if (existsSync(join(root, from))) copyFileSync(join(root, from), join(dir, to));
        else console.warn(`vibem-about-files: ${from} not found, left out`);
      }
      try {
        const out = execFileSync('pnpm', ['licenses', 'list', '--json', '-r', '--prod'], {
          cwd: root,
          encoding: 'utf8',
          maxBuffer: 64 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        const groups = JSON.parse(out || '{}') as Record<string, { name: string; license?: string }[]>;
        const counts = new Map<string, number>();
        for (const [license, pkgs] of Object.entries(groups)) {
          for (const p of pkgs) counts.set(p.license ?? license, (counts.get(p.license ?? license) ?? 0) + 1);
        }
        const by_license = Object.fromEntries([...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)));
        const total = [...counts.values()].reduce((a, b) => a + b, 0);
        writeFileSync(join(dir, 'licenses.json'), `${JSON.stringify({ total, by_license })}\n`);
      } catch (err) {
        console.warn(`vibem-about-files: no licence summary (${(err as Error).message.split('\n')[0]})`);
      }
    },
  };
}

/**
 * `.br` and `.gz` copies of the scripts and styles in `assets/` (VM-3084), which the master sends by `accept-encoding`
 * (`packages/master/src/web.ts`): it compresses nothing per request. Both, because browsers take brotli only over HTTPS
 * and on localhost. Only hashed names, so a copy can never belong to another build; source maps are left out.
 */
function compressedCopies(): Plugin {
  return {
    name: 'vibem-compressed-copies',
    apply: 'build',
    async writeBundle(options, bundle) {
      const jobs: Promise<void>[] = [];
      for (const name of Object.keys(bundle)) {
        if (!/^assets\/.*\.(?:js|css|svg)$/.test(name)) continue;
        const file = join(options.dir ?? 'dist', name);
        const data = readFileSync(file);
        if (data.length < 1024) continue;
        const params = { [constants.BROTLI_PARAM_SIZE_HINT]: data.length };
        jobs.push(
          promisify(gzip)(data, { level: 9 }).then((out) => writeFileSync(`${file}.gz`, out)),
          promisify(brotliCompress)(data, { params }).then((out) => writeFileSync(`${file}.br`, out)),
        );
      }
      await Promise.all(jobs);
    },
  };
}

/**
 * Leaves the unused schemas of `@vibem/shared` out of the bundle (VM-3078). A page importing one constant of a schema file
 * brought every schema along, because a bundler cannot know that building one has no effect: the browser built the whole
 * API's schemas before the first paint. A computed top-level `const` becomes a call marked pure, dropped when unused.
 */
function pureSchemas(): Plugin {
  const shared = join(import.meta.dirname, '..', 'shared', 'src').replaceAll('\\', '/');
  return {
    name: 'vibem-pure-schemas',
    apply: 'build',
    transform(code, id) {
      if (!id.startsWith(`${shared}/`)) return null;
      const spans: [number, number][] = [];
      for (const node of this.parse(code).body) {
        const decl = node.type === 'ExportNamedDeclaration' ? node.declaration : node;
        if (decl?.type !== 'VariableDeclaration' || decl.kind !== 'const') continue;
        for (const { id: name, init } of decl.declarations) {
          if (!init || name.type !== 'Identifier' || /Function|Literal|Identifier/.test(init.type)) continue;
          const text = code.slice(init.start, init.end);
          if (text.includes('(') && !/\bawait\b/.test(text)) spans.push([init.start, init.end]);
        }
      }
      if (!spans.length) return null;
      let out = '';
      let at = 0;
      for (const [start, end] of spans) {
        out += `${code.slice(at, start)}/* @__PURE__ */ (() => (${code.slice(start, end)}))()`;
        at = end;
      }
      // Lines stay where they are, so the source map still fits.
      return { code: out + code.slice(at), map: null };
    },
  };
}

export default defineConfig(({ command }) => {
  const id = command === 'build' ? buildId() : 'dev';
  return {
    plugins: [react(), tailwindcss(), pureSchemas(), buildStamp(id), aboutFiles(), compressedCopies()],
    define: { 'import.meta.env.VIBEM_WEB_BUILD': JSON.stringify(id) },
    resolve: { conditions: ['@vibem/source'] },
    // Dev server proxies the API (and its WebSocket) to a master on :3100 (VIBEM_DEV_MASTER to change).
    server: {
      port: 3110,
      strictPort: true,
      proxy: {
        '/api': { target: process.env.VIBEM_DEV_MASTER ?? 'http://127.0.0.1:3100', ws: true, changeOrigin: false },
      },
    },
    build: {
      outDir: 'dist',
      sourcemap: true,
      rolldownOptions: {
        output: {
          // Without groups every helper two pages share is a file of its own: 93 requests at start (VM-3085).
          codeSplitting: {
            groups: [
              { name: 'start', tags: ['$initial'], priority: 1 },
              { name: 'shared', minShareCount: 2, entriesAware: true, entriesAwareMergeThreshold: 60_000 },
            ],
          },
        },
      },
    },
  };
});
