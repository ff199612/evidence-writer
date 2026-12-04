import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  base: '/word-addin/',
  plugins: [react()],
  build: {
    outDir: '../word-addin-dist',
    emptyOutDir: true,
    rollupOptions: { input: 'taskpane.html' },
  },
  server: {
    port: 5190,
    proxy: { '/api': 'http://127.0.0.1:5173' },
  },
});
