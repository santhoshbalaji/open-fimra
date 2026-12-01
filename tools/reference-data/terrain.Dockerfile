ARG REFERENCE_IMAGE=open-fimra-reference-tools
FROM ${REFERENCE_IMAGE}
RUN --mount=from=ghcr.io/astral-sh/uv:0.9.18@sha256:5713fa8217f92b80223bc83aac7db36ec80a84437dbc0d04bbc659cae030d8c9,source=/uv,target=/bin/uv \
    uv pip install --python /opt/geo-worker/bin/python --no-deps --no-cache pmtiles==3.8.1
