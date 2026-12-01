FROM quay.io/keycloak/keycloak:26.8.2
RUN /opt/keycloak/bin/kc.sh build --db=postgres --health-enabled=true \
    --features-disabled=account,account-api,admin,admin-api
COPY --chown=1000:0 open-fimra-demo-realm.json /opt/keycloak/data/import/
