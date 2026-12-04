FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS base
WORKDIR /app

FROM base AS build
COPY package.json package-lock.json ./
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/core/package.json ./packages/core/
COPY packages/server/package.json ./packages/server/
COPY services/memory/package.json ./services/memory/
RUN npm ci --include=dev --ignore-scripts --no-audit --no-fund \
    --workspace packages/contracts --workspace packages/core --workspace packages/server --workspace services/memory \
    --include-workspace-root
COPY tsconfig.base.json ./
COPY packages/contracts/ ./packages/contracts/
COPY packages/core/ ./packages/core/
COPY packages/server/ ./packages/server/
COPY services/memory/ ./services/memory/
COPY notices/memory-service-npm.json ./notices/
COPY ops/assemble-runtime.mjs ./ops/
RUN npm run build --workspace packages/contracts --workspace packages/core --workspace packages/server --workspace services/memory \
    && cp -r packages/server/migrations packages/server/dist/migrations \
    && node ops/assemble-runtime.mjs \
    && chmod -R a+rX /runtime

FROM base AS runtime
COPY --from=build /runtime/ ./
COPY --chmod=0444 LICENSE notices/memory-service.txt ./
RUN dpkg-query -W > /usr/local/share/memory-os-packages.tsv && test -s /usr/local/LICENSE
ENV NODE_ENV=production
USER node
EXPOSE 8787
ENTRYPOINT ["node", "services/memory/dist/cli.js"]
CMD ["start"]
