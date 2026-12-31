import { defineConfig } from 'astro/config';
import { thirdPartyLicences } from './scripts/third-party-licences.mjs';

export default defineConfig({
  output: 'static',
  site: process.env.SITE_URL,
  base: process.env.SITE_BASE ?? '/',
  vite: {
    plugins: [{
      name: "shared-map-data",
      config(_config, { isSsrBuild }) {
        if (isSsrBuild) return;
        return { build: { rollupOptions: { output: {
          onlyExplicitManualChunks: true,
          manualChunks(id) {
            // Park pages reuse these modules without splitting the map's first load.
            if (/\/src\/(?:look\/(?:draw|cutoff|day-facts|passes-time|hospitals|month|numbers)\.ts|lib\/portal\/charts\.ts|lib\/fire-map\/(?:months|patience|publication|last-publication)\.ts)$/.test(id)) {
              return "map-data";
            }
          },
        } } } };
      },
    }],
  },
  integrations: [thirdPartyLicences()],
});
