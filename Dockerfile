FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS base

FROM base AS build
WORKDIR /build
ADD --checksum=sha256:2232fd3b120eadaa02e2b03d74ed938606d8decabb537a739a8adf1ce4379c37 https://codeload.github.com/dylansantwani/bambu-cloud-mcp/tar.gz/958e3f00b37d2853ba145d5e112aa910b4aa3d28 /tmp/bambu.tgz
RUN tar xzf /tmp/bambu.tgz --strip-components=1 && npm ci --ignore-scripts --no-audit --no-fund
COPY patches/ /tmp/patches/
RUN apt-get update && apt-get install -y --no-install-recommends patch && \
    patch --batch --fuzz=0 -p1 < /tmp/patches/cloud-login.patch && patch --batch --fuzz=0 -p1 < /tmp/patches/printer-mqtt.patch && \
    patch --batch --fuzz=0 -p1 < /tmp/patches/project-file-url.patch
RUN npm run build -- --sourceMap false --declaration false --declarationMap false && npm prune --omit=dev --ignore-scripts --no-audit && \
    rm dist/types.js dist/tools/signing.js dist/index.js

FROM base AS tunnel
WORKDIR /release
ADD --checksum=sha256:4160aa11731139c9403b71fa90bc4a92f9680b85af13d8d65e57dedc68c94ac5 https://github.com/openai/tunnel-client/releases/download/v0.0.22/tunnel-client-runtime-v0.0.22-linux-amd64.zip /tmp/runtime.zip
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates unzip && unzip -q /tmp/runtime.zip && ./tunnel-client-runtime --version

FROM base AS ffmpeg
WORKDIR /ffmpeg
ADD --checksum=sha256:d1406dea139dba8b99409d78222272fe25fe30cc5dad7e11c70874f45e4ed17f https://ffmpeg.org/releases/ffmpeg-7.1.6.tar.xz /tmp/ffmpeg.tar.xz
RUN apt-get update && apt-get install -y --no-install-recommends \
        gcc libc6-dev libgnutls28-dev make pkg-config xz-utils zlib1g-dev && \
    tar xf /tmp/ffmpeg.tar.xz --strip-components=1 && \
    ./configure \
        --disable-everything --disable-doc --disable-ffplay --disable-ffprobe \
        --disable-autodetect --disable-x86asm --disable-debug \
        --enable-network --enable-zlib --enable-gnutls \
        --enable-protocol=tls,tcp,udp,rtp,pipe \
        --enable-demuxer=rtsp,sdp,rtp,h264,hevc,mjpeg \
        --enable-parser=h264,hevc,mjpeg \
        --enable-decoder=h264,hevc,mjpeg \
        --enable-encoder=mjpeg \
        --enable-muxer=image2pipe,mjpeg \
        --enable-bsf=h264_mp4toannexb,hevc_mp4toannexb \
        --enable-swscale --enable-avfilter --enable-filter=format,scale,null && \
    make -j"$(nproc)" ffmpeg && strip ffmpeg

FROM base
WORKDIR /opt/bambu
ADD --chmod=0444 --checksum=sha256:36f2bcee347ec7adce719b5fd350099591a4d3d0ec4e039c7019890d78e152a0 https://raw.githubusercontent.com/bambulab/BambuStudio/0fb12db2029d38b100d9498c2af309c347a40946/resources/cert/printer.cer /opt/bambu/printer-ca.pem
COPY --from=build /build/package.json /build/LICENSE /build/README.md ./
COPY --from=build /build/dist ./dist
COPY --from=build /build/node_modules ./node_modules
COPY --from=tunnel /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=tunnel /release/ /opt/tunnel/
COPY --from=ffmpeg /ffmpeg/ffmpeg /usr/local/bin/ffmpeg
COPY --from=ffmpeg /ffmpeg/LICENSE.md /ffmpeg/COPYING.LGPLv2.1 /opt/ffmpeg/
COPY app/ ./
COPY --chmod=755 bin/bambu /usr/local/bin/bambu
ENV HOME=/config BAMBU_MCP_CONFIG_DIR=/config/bambu
RUN mkdir -p -m 0700 /config && chown 99:100 /config
USER 99:100
ENTRYPOINT ["bambu"]
CMD ["serve"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s CMD ["bambu", "health"]
