# syntax=docker/dockerfile:1

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json vitest.config.ts ./
COPY apps ./apps
COPY packages ./packages
COPY scripts ./scripts
COPY examples ./examples
COPY fixtures ./fixtures
COPY db ./db
# Refresh inherited Alpine packages before dependency installation.
# Pin npm to a fixed release compatible with Node 22 (>=22.9.0); never float.
RUN apk upgrade --no-cache \
 && apk info -v busybox libcrypto3 libssl3 \
 && npm ci \
 && npm run web:build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json tsconfig.json ./
COPY apps ./apps
COPY packages ./packages
COPY scripts ./scripts
COPY examples ./examples
COPY fixtures ./fixtures
COPY db ./db
COPY --from=build /app/apps/web/dist ./apps/web/dist
# Refresh runtime OS packages, install production dependencies, then pin
# the package-manager toolchain instead of retaining the base image's stale npm.
RUN apk upgrade --no-cache \
 && apk info -v busybox libcrypto3 libssl3 \
 && npm ci --omit=dev \
 && npm install --global npm@12.2.3 \
 && test "$(npm --version)" = "12.2.3"
USER node
EXPOSE 3000 3100
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT??3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["npm", "run", "start"]
