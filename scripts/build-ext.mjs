import { build } from 'vite';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');

async function run() {
  // 1. UI pages (sidepanel.html + dashboard.html + Web Worker)
  console.log('[build] 1/5 Building UI pages & worker...');
  await build({
    configFile: resolve(root, 'vite.config.ts'),
  });

  // 2. MAIN-world passive tap (must be self-contained IIFE)
  console.log('[build] 2/5 Building main-tap.js (IIFE)...');
  await build({
    configFile: false,
    root,
    publicDir: false,
    build: {
      outDir: resolve(root, 'dist'),
      emptyOutDir: false,
      target: 'es2022',
      minify: 'esbuild',
      lib: {
        entry: resolve(root, 'src/content/main-tap.ts'),
        name: 'SensiEdgeMainTap',
        formats: ['iife'],
        fileName: () => 'main-tap.js',
      },
    },
  });

  // 3. ISOLATED-world bridge + DOM fallback parsers (must be self-contained IIFE)
  console.log('[build] 3/5 Building bridge.js (IIFE)...');
  await build({
    configFile: false,
    root,
    publicDir: false,
    build: {
      outDir: resolve(root, 'dist'),
      emptyOutDir: false,
      target: 'es2022',
      minify: 'esbuild',
      lib: {
        entry: resolve(root, 'src/content/bridge.ts'),
        name: 'SensiEdgeBridge',
        formats: ['iife'],
        fileName: () => 'bridge.js',
      },
    },
  });

  // 4. Floating dock overlay over Sensibull pages (isolated IIFE)
  console.log('[build] 4/5 Building overlay.js (IIFE)...');
  await build({
    configFile: false,
    root,
    publicDir: false,
    build: {
      outDir: resolve(root, 'dist'),
      emptyOutDir: false,
      target: 'es2022',
      minify: 'esbuild',
      lib: {
        entry: resolve(root, 'src/content/overlay.ts'),
        name: 'SensiEdgeOverlay',
        formats: ['iife'],
        fileName: () => 'overlay.js',
      },
    },
  });

  // 5. MV3 Background service worker (ES module)
  console.log('[build] 5/5 Building service-worker.js (ES)...');
  await build({
    configFile: false,
    root,
    publicDir: false,
    build: {
      outDir: resolve(root, 'dist'),
      emptyOutDir: false,
      target: 'es2022',
      minify: 'esbuild',
      lib: {
        entry: resolve(root, 'src/background/service-worker.ts'),
        formats: ['es'],
        fileName: () => 'service-worker.js',
      },
      rollupOptions: {
        output: {
          inlineDynamicImports: true,
        },
      },
    },
  });

  console.log('[build] Done! Unpacked extension ready in dist/');
}

run().catch((err) => {
  console.error('[build] Failed:', err);
  process.exit(1);
});
