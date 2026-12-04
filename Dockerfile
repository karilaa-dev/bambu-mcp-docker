FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS base

FROM base AS build
WORKDIR /build
ADD --checksum=sha256:2232fd3b120eadaa02e2b03d74ed938606d8decabb537a739a8adf1ce4379c37 https://codeload.github.com/dylansantwani/bambu-cloud-mcp/tar.gz/958e3f00b37d2853ba145d5e112aa910b4aa3d28 /tmp/bambu.tgz
RUN tar xzf /tmp/bambu.tgz --strip-components=1 && npm ci --ignore-scripts --no-audit --no-fund
COPY patches/cloud-login.patch /tmp/cloud-login.patch
RUN apt-get update && apt-get install -y --no-install-recommends patch && patch --batch --fuzz=0 -p1 < /tmp/cloud-login.patch
# This package uses cloud MQTT exclusively. Verify the broker before sending the account token.
RUN grep -q 'rejectUnauthorized: false' src/mqtt-client.ts && sed -i 's/rejectUnauthorized: false/rejectUnauthorized: true/' src/mqtt-client.ts && \
    npm run build -- --sourceMap false --declaration false --declarationMap false && npm prune --omit=dev --ignore-scripts --no-audit && \
    rm dist/types.js dist/tools/signing.js dist/index.js

FROM base AS tunnel
WORKDIR /release
ADD --checksum=sha256:4160aa11731139c9403b71fa90bc4a92f9680b85af13d8d65e57dedc68c94ac5 https://github.com/openai/tunnel-client/releases/download/v0.0.22/tunnel-client-runtime-v0.0.22-linux-amd64.zip /tmp/runtime.zip
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates unzip && unzip -q /tmp/runtime.zip && ./tunnel-client-runtime --version

FROM base
WORKDIR /opt/bambu
COPY --from=build /build/package.json /build/LICENSE /build/README.md ./
COPY --from=build /build/dist ./dist
COPY --from=build /build/node_modules ./node_modules
COPY --from=tunnel /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=tunnel /release/ /opt/tunnel/
COPY app/ ./
COPY --chmod=755 bin/bambu /usr/local/bin/bambu
ENV HOME=/config BAMBU_MCP_CONFIG_DIR=/config/bambu
RUN mkdir -p -m 0700 /config && chown 99:100 /config
USER 99:100
ENTRYPOINT ["bambu"]
CMD ["serve"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s CMD ["bambu", "health"]
