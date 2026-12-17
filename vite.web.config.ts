import { cpSync } from 'node:fs';
import path from 'node:path';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

import { version } from './package.json';

export default defineConfig(({ mode }) => ({
  root: 'web',
  publicDir: '../public',
  plugins: [react(), {
    name: 'local-web-platform',
    enforce: 'pre',
    transform(source, id) {
      if (id !== path.resolve('src/shared/featureFlags.ts')) return;
      const cloudFlag = /export const ENABLE_MOBILE_REMOTE_AND_CLOUD_SYNC\s*=\s*(?:true|false)/;
      if (!cloudFlag.test(source)) this.error('Missing cloud access feature flag');
      return source.replace(cloudFlag, 'export const ENABLE_MOBILE_REMOTE_AND_CLOUD_SYNC = false');
    },
    writeBundle(options) {
      for (const name of ['cmaps', 'standard_fonts']) {
        cpSync(path.resolve('node_modules/pdfjs-dist', name), path.resolve(options.dir ?? 'dist-web/ui', 'pdfjs', name), { recursive: true });
      }
    },
  }],
  resolve: {
    alias: {
      './settings/ModelSettingsSection': path.resolve(__dirname, 'src/renderer/web/ModelSettings.tsx'),
      './components/login/FirstRunLoginIntroduction': path.resolve(__dirname, 'src/renderer/web/LocalWelcome.tsx'),
      '@shared': path.resolve(__dirname, 'src/shared'),
      '@': path.resolve(__dirname, 'src/renderer'),
    },
  },
  optimizeDeps: { esbuildOptions: { target: 'es2022' } },
  worker: { format: 'es' },
  define: { __LOCAL_VERSION__: JSON.stringify(version), __VERSION__: JSON.stringify('0.16.0') },
  build: {
    target: 'es2022',
    outDir: mode === 'enterprise' ? '../dist-web/enterprise' : '../dist-web/ui',
    emptyOutDir: true,
    reportCompressedSize: false,
  },
}));
