import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  base: '/word-addin/',
  plugins: [
    react(),
    {
      // The bundle is a pure IIFE (no import/export), but Vite always stamps
      // <script type="module">. IE11-based Word task panes cannot parse that,
      // so strip the attribute from the generated HTML on every build.
      name: 'classic-script-for-word-webview',
      transformIndexHtml: {
        order: 'post',
        handler(html) {
          // Keep `defer` so the IIFE still runs after the DOM is parsed. Stripping
        // type="module" without it would execute the bundle before #root exists.
        return html.replace(/<script type="module" crossorigin /g, '<script defer ');
        },
      },
    },
  ],
  build: {
    outDir: '../word-addin-dist',
    emptyOutDir: true,
    // Word task panes run inside an embedded WebView. Older Office (2016/2019
    // perpetual) uses IE11, which cannot parse <script type="module">.
    // Emit a single classic IIFE bundle so the addin loads in both WebView2 and IE11.
    target: 'es2015',
    rollupOptions: {
      input: 'taskpane.html',
      output: { format: 'iife' },
    },
  },
  server: {
    port: 5190,
    proxy: { '/api': 'http://127.0.0.1:5173' },
  },
});
