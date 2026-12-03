import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';

export default defineConfig({
  site: 'https://priscasantos.github.io',
  base: '/publications',
  trailingSlash: 'always',
  build: {
    format: 'directory',
  },
  output: 'static',
  integrations: [sitemap()],
});
