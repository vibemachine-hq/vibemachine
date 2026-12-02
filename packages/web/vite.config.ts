import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

export default defineConfig(({ command }) => {
  const id = command === 'build' ? buildId() : 'dev';
  return {
    plugins: [react(), tailwindcss(), buildStamp(id)],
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
    build: { outDir: 'dist', sourcemap: true },
  };
});
