import { defineConfig, type Plugin } from 'vite';
import preact from '@preact/preset-vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import path from 'node:path';

/**
 * Move the large inlined <script type="module"> from <head> to the end of <body>
 * so the browser paints the inline boot splash on frame 0 before parsing JS.
 */
function moveInlineScriptToBodyEnd(): Plugin {
  return {
    name: 'agy-move-script-to-body-end',
    enforce: 'post',
    generateBundle(_options, bundle) {
      for (const item of Object.values(bundle)) {
        if (item.type === 'asset' && item.fileName.endsWith('.html') && typeof item.source === 'string') {
          const match = item.source.match(/<script type="module"[^>]*>[\s\S]*?<\/script>/);
          if (match) {
            const scriptTag = match[0];
            const withoutScript = item.source.replace(scriptTag, () => '');
            item.source = withoutScript.replace('</body>', () => `${scriptTag}\n  </body>`);
          }
        }
      }
    },
  };
}

export default defineConfig({
  root: path.resolve(__dirname, 'packages/web'),
  plugins: [preact(), viteSingleFile(), moveInlineScriptToBodyEnd()],
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, 'packages/shared'),
    },
  },
  esbuild: {
    drop: ['debugger'],
    legalComments: 'none',
  },
  build: {
    outDir: path.resolve(__dirname, 'dist'),
    emptyOutDir: false,
    target: 'es2022',
    modulePreload: false,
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
