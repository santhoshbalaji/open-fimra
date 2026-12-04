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

args=("$1")
docker_args=(--rm --cpus 2 --memory 2g)
case "$1" in
    build)
        : "${REF_VERSION:?Set REF_VERSION to a new reference data version}"
        mode=rw
        mkdir -p "$root"
        ;;
    verify)
        mode=ro
        docker_args+=(--network none --read-only)
        ;;
    context)
        : "${CONTEXT_VERSION:?Set CONTEXT_VERSION to a new footprint-context reference version}"
        mode=rw
        ;;
    terrain)
        : "${TERRAIN_VERSION:?Set TERRAIN_VERSION to a new terrain version}"
        : "${REF_VERSION:?Set REF_VERSION to the source reference version}"
        terrain_root=${FIMRA_TERRAIN_ROOT:-"$root/terrain"}
        terrain_root=${terrain_root/#\~\//$HOME/}
        # Validate before creating the output folder or binding it into Docker.
        ancestor="$terrain_root"
        while [[ ! -e "$ancestor" && ! -L "$ancestor" ]]; do
            ancestor=$(dirname "$ancestor")
        done
        if git -C "$ancestor" rev-parse --is-inside-work-tree 2>/dev/null | grep -qx true; then
            echo 'Terrain data must live outside Git working trees.' >&2
            exit 2
        fi
        mkdir -p "$terrain_root"
        root=$(cd "$root" && pwd -P)
        terrain_root=$(cd "$terrain_root" && pwd -P)
        pipeline=$(cd "$(dirname "$0")" && pwd -P)
        exec docker run "${docker_args[@]}" \
            -e PYTHONDONTWRITEBYTECODE=1 -e OPENBLAS_NUM_THREADS=1 \
            -v "$pipeline:/tool:ro" -v "$root:/reference:ro" -v "$terrain_root:/terrain" \
            --entrypoint python "$TERRAIN_IMAGE" /tool/terrain.py \
            --reference "/reference/$REF_VERSION" --output /terrain --version "$TERRAIN_VERSION" \
            --bounds "${FIMRA_INGEST_BOUNDS:-66,5,100,39}"
        ;;
    *) exit 2 ;;
esac
script=reference.py
if [[ "$1" == context ]]; then
    script=context_reference.py
    args=(--version "$CONTEXT_VERSION" --terrain-version "${TERRAIN_VERSION:-india-v1}" "${@:2}")
elif [[ -n "${REF_VERSION:-}" ]]; then
    args+=(--version "$REF_VERSION")
fi
root=$(cd "$root" && pwd -P)
if git -C "$root" rev-parse --is-inside-work-tree 2>/dev/null | grep -qx true; then
    echo 'Reference data must live outside Git working trees.' >&2
    exit 2
fi
pipeline=$(cd "$(dirname "$0")" && pwd -P)
exec docker run "${docker_args[@]}" \
    -e PYTHONDONTWRITEBYTECODE=1 -e OPENBLAS_NUM_THREADS=1 \
    -e FIMRA_INGEST_BOUNDS -e FIMRA_REFERENCE_ROOT=/reference \
    -v "$pipeline:/tool:ro" -v "$root:/reference:$mode" \
    --entrypoint python "$REFERENCE_IMAGE" "/tool/$script" "${args[@]}"
