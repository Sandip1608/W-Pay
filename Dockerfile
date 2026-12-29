# W-Pay service: API, event poller, dashboard and hosted checkout in one process.
# better-sqlite3 compiles a native module, so dependencies are installed in a stage that has a
# compiler and only the finished node_modules is copied into the runtime image.
FROM node:22-slim AS deps
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# The checkout's wallet picker (Stellar Wallets Kit), bundled into one file served from W-Pay itself.
# Built from the dev dependencies, which the runtime image does not carry.
FROM node:22-slim AS wallets
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY scripts/build-wallets.ts ./scripts/
RUN node_modules/.bin/tsx scripts/build-wallets.ts

FROM node:22-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
COPY --from=deps /app/node_modules ./node_modules

COPY tsconfig.json ./
COPY src ./src
COPY sdk ./sdk
COPY public ./public
COPY --from=wallets /app/public/vendor/wallets-kit.js ./public/vendor/wallets-kit.js
COPY scripts ./scripts
COPY examples ./examples

# SQLite lives here; mount a volume on it to keep invoices across restarts.
RUN mkdir -p /app/data && chown -R node:node /app/data
VOLUME /app/data
USER node

# Inside a container the service must listen on all interfaces; publish the port deliberately.
ENV HOST=0.0.0.0 PORT=3000 DB_PATH=/app/data/w-pay.db
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node_modules/.bin/tsx", "src/server.ts"]
