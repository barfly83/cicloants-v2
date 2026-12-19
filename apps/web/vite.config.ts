import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  build: {
    target: 'es2022',
    outDir: 'dist',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: {
          maplibre: ['maplibre-gl'],
          h3: ['h3-js'],
        },
      },
    },
  },
  server: {
    port: 5173,
    strictPort: false,
  },
});
