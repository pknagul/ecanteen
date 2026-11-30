# ---- ECANTEEN ----
FROM node:22-alpine
WORKDIR /app

# No npm dependencies, so there is nothing to install.
COPY package.json ./
COPY server.js ./
COPY seed ./seed
COPY scripts ./scripts
COPY public ./public

RUN npm run build \
 && mkdir -p /data \
 && chown -R node:node /data /app

ENV NODE_ENV=production \
    PORT=10000 \
    DATA_DIR=/data

USER node
EXPOSE 10000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:${PORT}/api/health || exit 1

CMD ["node", "server.js"]
