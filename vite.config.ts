import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': 'http://127.0.0.1:3000',
      '/signal': { target: 'ws://127.0.0.1:3000', ws: true }
    }
  },
  build: { outDir: 'dist/web' }
});
