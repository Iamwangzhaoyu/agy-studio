import { defineConfig, type Plugin } from 'vite';
import preact from '@preact/preset-vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

/**
 * Pure HTML transform used by compressSingleFilePayload() (also exported for unit tests).
 * Extracts the large Vite-inlined CSS and <script type="module"> payloads, compresses them
 * with gzip level 9 into Base64 <script type="text/plain"> tags, and appends a <1.2KB native
 * DecompressionStream('gzip') parallel bootstrapper before </body>.
 */
export function compressSingleFileHtml(html: string): string {
  let out = html;
  const headCloseIdx = out.indexOf('</head>');

  // 1. Extract the large Vite-inlined CSS (<style ...>...</style>, > 4 KB) while preserving the small boot <style>
  let compressedCssTag = '';
  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let largestStyle: { full: string; content: string } | null = null;
  let sm: RegExpExecArray | null;
  while ((sm = styleRe.exec(out)) !== null) {
    if (sm[1].length > 4096 && (!largestStyle || sm[1].length > largestStyle.content.length)) {
      largestStyle = { full: sm[0], content: sm[1] };
    }
  }
  if (largestStyle) {
    const gzCss = gzipSync(Buffer.from(largestStyle.content, 'utf8'), { level: 9 }).toString('base64');
    compressedCssTag = `<script id="agy-gz-css" type="text/plain">${gzCss}</script>`;
    out = out.replace(largestStyle.full, () => '');
  }

  // 2. Precisely extract <script type="module" ...>...</script> without being truncated by `</script>` inside JS strings
  let compressedJsTag = '';
  const updatedHeadCloseIdx = out.indexOf('</head>');
  const modStart = out.lastIndexOf('<script type="module"');
  if (modStart !== -1) {
    const openEnd = out.indexOf('>', modStart);
    const searchBound =
      updatedHeadCloseIdx !== -1 && modStart < updatedHeadCloseIdx ? updatedHeadCloseIdx : out.length;
    const modClose = openEnd !== -1 ? out.lastIndexOf('</script>', searchBound) : -1;
    if (openEnd !== -1 && modClose > openEnd) {
      const jsContent = out.slice(openEnd + 1, modClose);
      if (jsContent.trim().length > 0) {
        const gzJs = gzipSync(Buffer.from(jsContent, 'utf8'), { level: 9 }).toString('base64');
        compressedJsTag = `<script id="agy-gz-js" type="text/plain">${gzJs}</script>`;
        out = out.slice(0, modStart) + out.slice(modClose + '</script>'.length);
      }
    }
  }

  if (!compressedCssTag && !compressedJsTag) {
    return html;
  }

  // Compact native DecompressionStream('gzip') parallel bootstrapper (< 1.2 KB, 100% CSP-safe inline)
  const bootstrapScript =
    `<script>(async()=>{` +
    `const u=async i=>{const e=document.getElementById(i);if(!e)return'';` +
    `const b=atob(e.textContent.trim()),a=new Uint8Array(b.length);` +
    `for(let k=0;k<b.length;k++)a[k]=b.charCodeAt(k);e.remove();` +
    `return new Response(new Response(a).body.pipeThrough(new DecompressionStream('gzip'))).text()};` +
    `try{const[c,j]=await Promise.all([u('agy-gz-css'),u('agy-gz-js')]);` +
    `if(c){const s=document.createElement('style');s.textContent=c;document.head.appendChild(s)}` +
    `if(j){const s=document.createElement('script');s.type='module';s.textContent=j;document.body.appendChild(s)}` +
    `}catch(e){const el=document.getElementById('agy-boot-stage');` +
    `if(el)el.textContent='界面引擎解压失败: '+(e&&e.message||e);` +
    `if(window.__AGY_BOOT_STOP__)window.__AGY_BOOT_STOP__()}` +
    `})();</script>`;

  const payloadBlock = [compressedCssTag, compressedJsTag, bootstrapScript].filter(Boolean).join('\n    ');
  const bodyClose = out.lastIndexOf('</body>');
  if (bodyClose !== -1) {
    out = out.slice(0, bodyClose) + `    ${payloadBlock}\n  ` + out.slice(bodyClose);
  } else {
    out += `\n${payloadBlock}`;
  }
  void headCloseIdx;
  return out;
}

function compressSingleFilePayload(): Plugin {
  return {
    name: 'agy-compress-singlefile-payload',
    apply: 'build',
    enforce: 'post',
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        for (const item of Object.values(bundle)) {
          if (item.type === 'asset' && item.fileName.endsWith('.html') && typeof item.source === 'string') {
            item.source = compressSingleFileHtml(item.source);
          }
        }
      },
    },
  };
}

export default defineConfig({
  root: path.resolve(__dirname, 'packages/web'),
  plugins: [preact(), viteSingleFile(), compressSingleFilePayload()],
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
