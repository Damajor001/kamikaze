import { defineConfig } from 'vite';
// base './' keeps every asset path relative, so the same build works on
// GitHub Pages (/kamikaze/), Netlify (/) or any static host.
export default defineConfig({ base: './', build: { outDir: 'dist', target: 'es2020' } });
