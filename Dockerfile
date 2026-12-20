# SPACE RUNNER 3D — 실시간 멀티플레이 (Railway / Fly.io / Docker 어디서든)
FROM node:20-alpine

ENV NODE_ENV=production
WORKDIR /app

# 의존성 먼저 설치 (레이어 캐시 활용)
COPY package.json package-lock.json* ./
RUN npm install --omit=dev && npm cache clean --force

# 앱 코드 복사
COPY --chown=node:node server.js ./
COPY --chown=node:node public ./public

USER node
EXPOSE 3000
ENV PORT=3000
ENV HOST=0.0.0.0

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/health" > /dev/null 2>&1 || exit 1

CMD ["node", "server.js"]
