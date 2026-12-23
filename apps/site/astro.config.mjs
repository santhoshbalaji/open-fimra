import { defineConfig } from 'astro/config';
import { thirdPartyLicences } from './scripts/third-party-licences.mjs';
import { mapPreload } from './scripts/map-preload.mjs';
import { pageDesign } from './scripts/page-design.mjs';

export default defineConfig({
  output: 'static',
  site: process.env.SITE_URL,
  base: process.env.SITE_BASE ?? '/',
  integrations: [thirdPartyLicences(), mapPreload()],
  vite: { resolve: { alias: pageDesign() } },
});
