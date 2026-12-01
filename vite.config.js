import { defineConfig } from 'vite';
// base './' → GitHub Pages 하위 경로(/repo/)에서도 동작
export default defineConfig({
  base: './',
  build: { target: 'es2022', chunkSizeWarningLimit: 3000 },
});
