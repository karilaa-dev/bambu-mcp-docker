FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS base

FROM base AS dependencies
WORKDIR /opt/bambu
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM base AS ffmpeg
WORKDIR /ffmpeg
ADD --checksum=sha256:d1406dea139dba8b99409d78222272fe25fe30cc5dad7e11c70874f45e4ed17f https://ffmpeg.org/releases/ffmpeg-7.1.6.tar.xz /tmp/ffmpeg.tar.xz
RUN apt-get update && apt-get install -y --no-install-recommends \
        gcc libc6-dev make pkg-config xz-utils zlib1g-dev && \
    tar xf /tmp/ffmpeg.tar.xz --strip-components=1 && \
    ./configure \
        --disable-everything --disable-doc --disable-ffplay --disable-ffprobe \
        --disable-autodetect --disable-x86asm --disable-debug \
        --enable-network --enable-zlib \
        --enable-protocol=tcp,udp,rtp,pipe \
        --enable-demuxer=concat,rtsp,sdp,rtp,h264,hevc,mjpeg \
        --enable-parser=h264,hevc,mjpeg \
        --enable-decoder=h264,hevc,mjpeg \
        --enable-encoder=mjpeg \
        --enable-muxer=image2pipe,mjpeg \
        --enable-bsf=h264_mp4toannexb,hevc_mp4toannexb \
        --enable-swscale --enable-avfilter --enable-filter=format,scale,null,fps && \
    make -j"$(nproc)" ffmpeg && strip ffmpeg

FROM base
WORKDIR /opt/bambu
ADD --chmod=0444 --checksum=sha256:36f2bcee347ec7adce719b5fd350099591a4d3d0ec4e039c7019890d78e152a0 https://raw.githubusercontent.com/bambulab/BambuStudio/0fb12db2029d38b100d9498c2af309c347a40946/resources/cert/printer.cer /opt/bambu/printer-ca.pem
COPY --from=dependencies /opt/bambu ./
COPY --from=ffmpeg /ffmpeg/ffmpeg /usr/local/bin/ffmpeg
COPY --from=ffmpeg /ffmpeg/LICENSE.md /ffmpeg/COPYING.LGPLv2.1 /opt/ffmpeg/
COPY app/ ./app/
COPY --chmod=755 bin/bambu /usr/local/bin/bambu
ENV HOME=/config BAMBU_MCP_CONFIG_DIR=/config/bambu
RUN mkdir -p -m 0700 /config /files && chown 99:100 /config /files
USER 99:100
VOLUME /files
EXPOSE 8000
ENTRYPOINT ["bambu"]
CMD ["serve"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s CMD ["bambu", "health"]
