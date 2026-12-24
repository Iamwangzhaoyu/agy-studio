import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import path from 'node:path';

export default defineConfig({
  root: path.resolve(__dirname, 'packages/web'),
  plugins: [preact(), viteSingleFile()],
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, 'packages/shared'),
    },
  },
  build: {
    outDir: path.resolve(__dirname, 'dist'),
    emptyOutDir: false,
    target: 'es2022',
    assetsInlineLimit: 100000000,
    cssCodeSplit: false,
    minify: 'esbuild',
    rollupOptions: {
      input: path.resolve(__dirname, 'packages/web/app.html'),
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
