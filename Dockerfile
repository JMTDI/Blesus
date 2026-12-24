# The Blesus server (the browser version). See server/README.md.

FROM node:24-trixie-slim AS web
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY vite.web.config.ts web.html tsconfig.json tsconfig.node.json ./
COPY public ./public
COPY src ./src
COPY src-tauri/icons ./src-tauri/icons
RUN npx vite build -c vite.web.config.ts

FROM rust:1-trixie AS server
WORKDIR /app
COPY core ./core
COPY server ./server
RUN cargo build --release --locked --manifest-path server/Cargo.toml

FROM debian:trixie-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates openssl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --uid 10001 --no-create-home blesus \
    && install -d -o blesus -g blesus -m 700 /data
COPY --from=server /app/server/target/release/blesus-server /usr/local/bin/
COPY --from=web /app/dist-web /usr/share/blesus
ENV BLESUS_DATA=/data BLESUS_WEB=/usr/share/blesus BLESUS_LISTEN=0.0.0.0:8080
USER blesus
EXPOSE 8080
CMD ["blesus-server"]
