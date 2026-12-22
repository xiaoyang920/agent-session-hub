import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  plugins: [react()],
  root: path.resolve(__dirname, 'src/renderer'),
  base: './',
  build: {
    outDir: path.resolve(__dirname, 'dist'),
    emptyOutDir: true,
    rollupOptions: { input: {
      app: path.resolve(__dirname, 'src/renderer/index.html'),
      mirror: path.resolve(__dirname, 'src/renderer/mirror.html'),
    } },
  },
  server: {
    port: 5179,
    strictPort: true,
  },
});
