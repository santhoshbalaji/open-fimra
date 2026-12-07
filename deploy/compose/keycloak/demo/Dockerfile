FROM quay.io/keycloak/keycloak:26.8.2
RUN /opt/keycloak/bin/kc.sh build --db=postgres --health-enabled=true \
    --features-disabled=account,account-api,admin,admin-api
COPY --chown=1000:0 deploy/compose/keycloak/demo/open-fimra-demo-realm.json /opt/keycloak/data/import/
COPY --chown=1000:0 deploy/compose/keycloak/demo/theme /opt/keycloak/themes/atlas
COPY --chown=1000:0 apps/site/src/tokens.css /opt/keycloak/themes/atlas/login/resources/css/atlas-tokens.css
COPY --chown=1000:0 apps/site/src/fonts/inter-latin.woff2 apps/site/src/fonts/newsreader-latin.woff2 /opt/keycloak/themes/atlas/login/resources/fonts/
