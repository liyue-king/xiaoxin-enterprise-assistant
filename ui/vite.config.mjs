import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

const root = import.meta.dirname;

export default defineConfig({
  base: '/v2-build/',
  plugins: [vue()],
  server: {
    port: 5174,
    watch: {
      ignored: ['**/.*.tmpdir/**', '**/node_modules/**'],
    },
    proxy: {
      '/api': 'http://127.0.0.1:8090',
    },
  },
  build: {
    outDir: resolve(root, '../web/v2-build'),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        web: resolve(root, 'packages/web/index.html'),
        mobile: resolve(root, 'packages/mobile/index.html'),
      },
    },
  },
});
