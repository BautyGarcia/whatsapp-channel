# Daemon image for running whatsapp-channel on a server (VPS mode).
# Build from the repository root: docker build -f deploy/Dockerfile -t whatsapp-channel .
FROM node:22-bookworm-slim

# tzdata: readable local times in logs. git/python3/make/g++: only needed if a dependency has to be compiled.
RUN apt-get update \
  && apt-get install -y --no-install-recommends tzdata git python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
COPY patches ./patches
COPY scripts ./scripts
RUN npm ci --ignore-scripts --no-audit --no-fund && node scripts/apply-patches.mjs --strict
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# State (WhatsApp auth, messages.sqlite, daemon.sock, token, logs) lives in the mounted volume.
ENV WHATSAPP_CHANNEL_HOME=/data
ENV NODE_ENV=production
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]

# No ports: clients reach /data/daemon.sock through an SSH unix-socket forward.
CMD ["node", "dist/daemon-main.js", "--home", "/data"]
