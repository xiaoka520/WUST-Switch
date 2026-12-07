FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates chromium fonts-noto-cjk novnc openbox tini websockify x11-utils x11vnc xauth xvfb \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o node -g node -m 0700 /data \
    && install -d -m 1777 /tmp/.X11-unix

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY web ./web
COPY --chmod=0755 docker/entrypoint.sh /usr/local/bin/wustswitch-entrypoint

ENV HOME=/data \
    WS_STATE_DIR=/data \
    WS_BIND_HOST=0.0.0.0 \
    WS_CHROME=/usr/bin/chromium \
    WS_PORT=8765 \
    DISPLAY=:99

USER node
EXPOSE 8765 6080
ENTRYPOINT ["tini", "--", "wustswitch-entrypoint"]
CMD ["node", "src/cli.js", "serve"]
