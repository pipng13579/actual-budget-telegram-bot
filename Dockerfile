FROM node:22-slim AS base
WORKDIR /app

FROM base AS dependencies
# npm can invoke node-gyp even when better-sqlite3 supplies a prebuilt addon.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY scripts/patch-actual-api.js ./scripts/
RUN npm_config_nodedir=/usr/local npm ci --omit=dev

FROM base AS runtime
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY bot.js parser.js receipt.js telegram-rate-limit.js dates.js conversations.js submission-journal.js submissions.js diagnostics.js api-logging.js ./
RUN node -e "const db = require('better-sqlite3')(':memory:'); if (db.prepare('SELECT 1').pluck().get() !== 1) process.exit(1); db.close(); require('@actual-app/api')"

# Mount /data persistently. Run only one bot process per token/cache/journal.
ENV ACTUAL_DATA_DIR=/data
ENV BOT_DATA_DIR=/data/bot-data
ENV TZ=Asia/Singapore

CMD ["sh", "-c", "if [ -n \"$GCP_KEY_BASE64\" ]; then umask 077; printf '%s' \"$GCP_KEY_BASE64\" | base64 -d > /app/gcp-key.json || exit 1; export GOOGLE_APPLICATION_CREDENTIALS=/app/gcp-key.json; fi; exec node bot.js"]
