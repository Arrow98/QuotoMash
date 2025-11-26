FROM node:24-alpine

WORKDIR /app

RUN addgroup -S appgroup && adduser -S appuser -G appgroup \
  && mkdir -p /app/data && chown -R appuser:appgroup /app

COPY package.json tsconfig.json ./
COPY src ./src

USER appuser

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4020 \
    DB_PATH=/app/data/quotamesh.db

EXPOSE 4020

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4020/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.ts"]
