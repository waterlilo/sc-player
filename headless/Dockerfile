# Headless sc player HTTP daemon: builds from the repository root (`docker build -f headless/Dockerfile .`).
FROM node:24-slim AS build

WORKDIR /build
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY tsconfig.json tsconfig.node.json tsconfig.web.json ./
COPY scripts/build-headless.mjs ./scripts/build-headless.mjs
COPY src/shared ./src/shared
COPY src/main ./src/main
COPY src/headless ./src/headless
RUN npm run build:headless

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production \
    NODE_USE_ENV_PROXY=1 \
    HOST=0.0.0.0 \
    PORT=8792 \
    SCPLAYER_DATA_DIR=/data

RUN mkdir -p /data && chown node:node /data
COPY LICENSE ./LICENSE
COPY --from=build /build/out/headless/server.mjs ./server.mjs

VOLUME ["/data"]
USER node
EXPOSE 8792
CMD ["node", "/app/server.mjs"]
