FROM node:22-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && install -d -o node -g node -m 0700 /data /credentials
COPY LICENSE ./LICENSE
COPY src ./src
COPY web ./web

ENV WS_CREDENTIAL_KEY_FILE=/credentials/master-key \
    WS_STATE_DIR=/data \
    WS_API_BIND_HOST=0.0.0.0 \
    WS_WEB_BIND_HOST=0.0.0.0 \
    WS_PORT=8765

USER node
EXPOSE 8765 8766
CMD ["node", "src/cli.js", "serve"]
