FROM node:20-alpine

WORKDIR /app

# Create mount points and app directory owned by node so we avoid slow recursive chown
RUN mkdir -p /novels /data && chown node:node /app /novels /data

USER node

# Copy package manifests and install production dependencies
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# Copy application source
COPY --chown=node:node server ./server
COPY --chown=node:node public ./public
COPY --chown=node:node scripts ./scripts
COPY --chown=node:node novels ./novels

# Default environment variables for NAS deployment
ENV NODE_ENV=production
ENV PORT=3000
ENV NOVELS_DIR=/novels
ENV DATA_DIR=/data
ENV NODE_OPTIONS="--max-old-space-size=512"

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT:-3000}/api/health" || exit 1

CMD ["node", "server/index.js"]
