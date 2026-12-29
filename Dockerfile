FROM node:20-alpine

WORKDIR /app

# Copy package manifests and install production dependencies
COPY package.json package-lock.json* ./
RUN npm install --omit=dev

# Copy application source
COPY server ./server
COPY public ./public
COPY scripts ./scripts
COPY novels ./novels

# Default environment variables for NAS deployment
ENV NODE_ENV=production
ENV PORT=3000
ENV NOVELS_DIR=/novels
ENV DATA_DIR=/data
ENV NODE_OPTIONS="--max-old-space-size=512"

# Create mount points for NAS novels folder and sync data folder and drop root privileges
RUN mkdir -p /novels /data && chown -R node:node /app /novels /data

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server/index.js"]
