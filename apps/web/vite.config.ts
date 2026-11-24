import path from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import legacy from '@vitejs/plugin-legacy';
import { defineConfig } from 'vite';
import { legacyCssPlugin } from './vite-plugin-legacy-css.js';

function fixSafari12LegacyDetector() {
  return {
    name: 'fix-safari12-legacy-detector',
    enforce: 'post' as const,
    transformIndexHtml(html: string) {
      let result = html.replace(
        'import.meta.url;import("_").catch(()=>1);(async function*(){})().next();',
        'import.meta.url;import("_").catch(()=>1);(async function*(){})().next();if(typeof BigInt==="undefined"||typeof globalThis==="undefined")throw new Error("legacy");',
      );
      const polyfillScriptMatch = result.match(
        /<head>\s*(<script type="module" crossorigin src="[^"]*polyfills[^"]*"><\/script>)/i,
      );
      if (polyfillScriptMatch) {
        const polyfillScript = polyfillScriptMatch[1];
        result = result.replace(polyfillScriptMatch[0], '<head>\n');
        result = result.replace(
          /(<script type="module" crossorigin src="[^"]*index[^"]*"><\/script>)/i,
          `${polyfillScript}\n    $1`,
        );
      }
      return result;
    },
  };
}

export default defineConfig(() => ({
  plugins: [
    react(),
    tailwindcss(),
    legacy({
      targets: ['ios >= 10', 'safari >= 10', 'chrome >= 60'],
      modernTargets: ['safari >= 14', 'ios >= 14', 'chrome >= 80', 'firefox >= 78', 'edge >= 80'],
      modernPolyfills: true,
      renderLegacyChunks: true,
    }),
    fixSafari12LegacyDetector(),
    legacyCssPlugin(),
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  build: {
    outDir: 'dist',
    target: 'es2015',
  },
  server: {
    port: 5173,
    hmr: process.env.DISABLE_HMR !== 'true',
    ...(process.env.DISABLE_HMR === 'true' ? { ws: false as const } : {}),
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: true,
      },
      '/socket.io': {
        target: 'http://127.0.0.1:3001',
        ws: true,
      },
    },
  },
}));
