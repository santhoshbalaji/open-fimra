FROM node:24.22.3-bookworm-slim AS web
WORKDIR /src/apps/web
COPY apps/web/package.json apps/web/pnpm-lock.yaml ./
RUN corepack pnpm install --frozen-lockfile
COPY apps/web ./
COPY apps/site/public/fonts /src/apps/site/public/fonts
COPY apps/site/src/fonts /src/apps/site/src/fonts
COPY apps/site/src/tokens.css /src/apps/site/src/tokens.css
COPY apps/site/src/look/tokens.css /src/apps/site/src/look/tokens.css
COPY docs/design-system /src/docs/design-system
COPY packages/india-map /src/packages/india-map
COPY packages/map-symbols /src/packages/map-symbols
COPY packages/satellite-pictures /src/packages/satellite-pictures
COPY packages/form-schema/ts /src/packages/form-schema/ts
COPY packages/form-schema/form.schema.json /src/packages/form-schema/form.schema.json
COPY services/geo-worker/situation-report-symbols.json /src/services/geo-worker/situation-report-symbols.json
RUN corepack pnpm build

FROM caddy:2.11.9-builder-alpine AS caddy-build
RUN xcaddy build v2.11.9 --with github.com/mholt/caddy-ratelimit@5625512f24f6f59d6f64fb3aafe5eecff0b286db

FROM caddy:2.11.9-alpine
COPY --from=caddy-build /usr/bin/caddy /usr/bin/caddy
COPY --from=web /src/apps/web/dist/web/browser /srv/web
COPY deploy/compose/Caddyfile.demo /etc/caddy/Caddyfile
USER 65534:65534
