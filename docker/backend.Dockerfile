FROM node:22.23.5-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS build

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack enable && corepack install && pnpm install --frozen-lockfile

COPY tsconfig*.json nest-cli.json ./
COPY apps/backend ./apps/backend
COPY libs ./libs
COPY drizzle ./drizzle
RUN pnpm build

FROM node:22.23.5-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS runtime

WORKDIR /app
ENV NODE_ENV=production

COPY --from=build --chown=node:node /app/package.json /app/pnpm-lock.yaml /app/pnpm-workspace.yaml ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/apps/backend/scripts ./apps/backend/scripts
COPY --from=build --chown=node:node /app/drizzle ./drizzle
RUN mkdir -p /app/upload /app/logs && chown node:node /app/upload /app/logs

EXPOSE 3000

USER node

CMD ["sh", "-c", "node apps/backend/scripts/migrate.cjs && node dist/apps/backend/apps/backend/src/main.js"]
