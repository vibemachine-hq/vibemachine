import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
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
});
