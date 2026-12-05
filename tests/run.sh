#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
for suite in smoke console oauth; do
    docker run --rm --init --network none --cap-drop ALL --security-opt no-new-privileges \
        --read-only --tmpfs /config:uid=0,gid=100,mode=0775 --tmpfs /tmp --tmpfs /files:uid=0,gid=100,mode=0775 \
        -v "$PWD/tests:/tests:ro" --entrypoint node "${IMAGE:-bambu-mcp:local}" --test "/tests/$suite.mjs"
done
