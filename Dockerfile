# syntax=docker/dockerfile:1

FROM node:24-slim AS deps
WORKDIR /app

RUN npm install -g pnpm@12.26.0

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

FROM deps AS builder
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src

RUN pnpm build && pnpm prune --prod

FROM node:24-slim AS runner
WORKDIR /app

ARG GIT_SHA=dev
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8000
ENV APP_VERSION=$GIT_SHA

RUN groupadd --system --gid 1001 bita \
  && useradd --system --uid 1001 --gid bita --home /app --shell /usr/sbin/nologin bita

COPY --from=builder --chown=bita:bita /app/package.json ./package.json
COPY --from=builder --chown=bita:bita /app/node_modules ./node_modules
COPY --from=builder --chown=bita:bita /app/dist ./dist
COPY --chown=bita:bita scripts/alert-probe.mjs ./scripts/alert-probe.mjs
COPY --chown=bita:bita prompts ./prompts
COPY --chown=bita:bita drizzle ./drizzle

USER bita
EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8000) + '/health/live').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "dist/server.js"]
