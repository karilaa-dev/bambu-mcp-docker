#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

# The key belongs to a throwaway, offline test CA for this run only.
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
sh tests/make-fixture.sh "$fixture"

for suite in tests/*.test.mjs tests/mqtts.mjs tests/ftps.mjs tests/liveview.mjs tests/end-to-end.mjs tests/smoke.mjs tests/console.mjs tests/oauth.mjs; do
    echo "Testing $suite"
    docker run --rm --init --network none --cap-drop ALL --security-opt no-new-privileges \
        --read-only --tmpfs /config:uid=0,gid=100,mode=0775 --tmpfs /tmp --tmpfs /files:uid=0,gid=100,mode=0775 \
        -v "$fixture:/fixtures:ro" -v "$PWD/tests:/opt/bambu/tests:ro" \
        --entrypoint node "${IMAGE:-bambu-mcp:local}" --test "$suite"
done
