FROM quay.io/keycloak/keycloak:26.8.2
RUN /opt/keycloak/bin/kc.sh build --db=postgres --health-enabled=true \
    --features-disabled=account,account-api,admin,admin-api
COPY --chown=1000:0 deploy/compose/keycloak/demo/open-fimra-demo-realm.json /opt/keycloak/data/import/
# The same sign-in pages as development: see the Keycloak mounts in compose.dev.yml.
COPY --chown=1000:0 deploy/compose/keycloak/theme/ /opt/keycloak/themes/
COPY --chown=1000:0 apps/site/src/tokens.css /opt/keycloak/themes/fimra-site/login/resources/css/site-tokens.css
COPY --chown=1000:0 apps/site/src/look/tokens.css /opt/keycloak/themes/fimra-site/login/resources/css/look-tokens.css
COPY --chown=1000:0 apps/site/src/fonts/ibm-plex-sans-latin.woff2 /opt/keycloak/themes/fimra-site/login/resources/fonts/
COPY --chown=1000:0 apps/site/public/media/lockup-light.svg apps/site/public/media/lockup-dark.svg /opt/keycloak/themes/fimra-site/login/resources/img/
