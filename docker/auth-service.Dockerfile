FROM node:22.24.0-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS base
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack enable && corepack install

FROM base AS prod-deps
RUN pnpm install --prod --frozen-lockfile

FROM base AS build
RUN pnpm install --frozen-lockfile

COPY tsconfig*.json nest-cli.json ./
COPY apps/auth-service ./apps/auth-service
COPY libs ./libs
RUN pnpm build:auth-service

FROM alpine:3.25@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e AS runtime
RUN apk upgrade --no-cache && apk add --no-cache libstdc++ libatomic ca-certificates \
    && addgroup -g 1000 node && adduser -D -u 1000 -G node node
COPY --from=base /usr/local/bin/node /usr/local/bin/docker-entrypoint.sh /usr/local/bin/

WORKDIR /app
ENV NODE_ENV=production

COPY --from=base /app/package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist/apps/auth-service ./dist/apps/auth-service

EXPOSE 50051

USER node
ENTRYPOINT ["docker-entrypoint.sh"]

CMD ["node", "dist/apps/auth-service/apps/auth-service/src/main.js"]
