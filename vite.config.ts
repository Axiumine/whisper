import { defineConfig } from 'vite';

// The proxy avoids CORS in dev: the browser talks to Vite, Vite forwards to whisper-server.
// /api/inference -> http://127.0.0.1:8081/inference
export default defineConfig({
  // The worklet is loaded via `?worker&url`: ES format so `addModule` gets a
  // valid module in the production build too.
  worker: { format: 'es' },
  server: {
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8081',
        changeOrigin: false,
        rewrite: (p: string) => p.replace(/^\/api/, ''),
      },
    },
  },
});
