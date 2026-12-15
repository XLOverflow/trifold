import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';

export default defineConfig({
  root: path.resolve(import.meta.dirname),
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@shared': path.resolve(import.meta.dirname, '../shared'),
    },
  },
  server: {
    port: 5179,
    strictPort: false,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4319',
        changeOrigin: true,
        // The API only accepts its own origin. Drop Origin for pages served by this dev server;
        // forward any other Origin unchanged so the API still rejects it.
        configure: proxy => {
          proxy.on('proxyReq', (proxyReq, req) => {
            if (req.headers.origin === `http://${req.headers.host}`) proxyReq.removeHeader('origin');
          });
        },
      },
    },
  },
  build: {
    outDir: path.resolve(import.meta.dirname, '../dist/web'),
    emptyOutDir: true,
  },
});
