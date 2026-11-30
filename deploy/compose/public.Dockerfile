FROM golang:1.26-alpine AS build
WORKDIR /src
COPY packages/form-schema packages/form-schema
COPY packages/starter-pack packages/starter-pack
COPY packages/state-extract packages/state-extract
COPY services/api services/api
WORKDIR /src/services/api
RUN CGO_ENABLED=0 go build -trimpath -o /out/fimra .
RUN CGO_ENABLED=0 GOBIN=/out go install -trimpath \
    -tags=no_clickhouse,no_libsql,no_mssql,no_mysql,no_sqlite3,no_vertica,no_ydb \
    github.com/pressly/goose/v3/cmd/goose@v3.30.1

FROM alpine:3.23
RUN apk add --no-cache ca-certificates
COPY --from=build /out/fimra /out/goose /usr/local/bin/
COPY db/migrations /migrations
USER 65534:65534
ENTRYPOINT ["fimra"]
