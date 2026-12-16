FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY bot ./bot

ENV NODE_ENV=production
ENV AUDIT_DB_PATH=/data/chatops.sqlite

RUN mkdir -p /data && chown -R node:node /app /data
USER node

CMD ["node", "bot/app.js"]