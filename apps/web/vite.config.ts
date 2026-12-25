import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

/**
 * Scrive in dist/sw.js un identificativo della build (impronta di tutti i file generati), al posto
 * di __BUILD_ID__: a ogni versione nuova il service worker cambia da solo e la cache vecchia si svuota.
 */
function serviceWorkerBuildId(): Plugin {
  let outDir = 'dist';
  return {
    name: 'cicloants-sw-build-id',
    apply: 'build',
    configResolved(config) {
      outDir = join(config.root, config.build.outDir);
    },
    writeBundle(_options, bundle) {
      const hash = createHash('sha256');
      for (const name of Object.keys(bundle).sort()) {
        const item = bundle[name];
        hash.update(name);
        hash.update(item.type === 'chunk' ? item.code : item.source);
      }
      const file = join(outDir, 'sw.js');
      if (!existsSync(file)) return;
      const id = hash.digest('hex').slice(0, 12);
      const assets = Object.keys(bundle)
        .filter((n) => n.startsWith('assets/'))
        .sort()
        .map((n) => `'./${n}',`)
        .join('\n  ');
      writeFileSync(file, readFileSync(file, 'utf8').replace('__BUILD_ID__', id).replace('/*__ASSETS__*/', assets));
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [serviceWorkerBuildId()],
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
