#!/usr/bin/env bash
# Bind only the reference root and the pipeline into the worker.
set -euo pipefail

root=${FIMRA_REFERENCE_ROOT:-"$HOME/fimra-data/reference"}
root=${root/#\~\//$HOME/}
ancestor="$root"
while [[ ! -e "$ancestor" && ! -L "$ancestor" ]]; do
    ancestor=$(dirname "$ancestor")
done
if git -C "$ancestor" rev-parse --is-inside-work-tree 2>/dev/null | grep -qx true; then
    echo 'Reference data must live outside Git working trees.' >&2
    exit 2
fi

args=()
network=()
case "$1" in
    build)
        : "${REF_VERSION:?Set REF_VERSION to a new reference data version}"
        args=(--version "$REF_VERSION")
        mkdir -p "$root"
        ;;
    verify)
        if [[ -n "${REF_VERSION:-}" ]]; then
            args=(--version "$REF_VERSION")
        fi
        network=(--network none --read-only)
        ;;
    *) exit 2 ;;
esac
root=$(cd "$root" && pwd -P)
if git -C "$root" rev-parse --is-inside-work-tree 2>/dev/null | grep -qx true; then
    echo 'Reference data must live outside Git working trees.' >&2
    exit 2
fi
pipeline=$(cd "$(dirname "$0")" && pwd -P)
mode=rw
if [[ "$1" == verify ]]; then
    mode=ro
fi
exec docker run --rm --cpus 2 --memory 2g ${network[@]+"${network[@]}"} \
    -e PYTHONDONTWRITEBYTECODE=1 -e OPENBLAS_NUM_THREADS=1 \
    -e FIMRA_INGEST_BOUNDS -e FIMRA_REFERENCE_ROOT=/reference \
    -v "$pipeline:/tool:ro" -v "$root:/reference:$mode" \
    --entrypoint python "$REFERENCE_IMAGE" /tool/reference.py "$1" ${args[@]+"${args[@]}"}
