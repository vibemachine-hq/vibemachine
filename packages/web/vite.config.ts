import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  resolve: { conditions: ['@vibem/source'] },
  server: { port: 3110, strictPort: true },
  build: { outDir: 'dist', sourcemap: true },
});
