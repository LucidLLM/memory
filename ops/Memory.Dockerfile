FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS build
WORKDIR /app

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

FROM debian:bookworm-20261123-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS runtime
# Drop build-time package logs and the auxiliary loader cache in the install layer.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        libatomic1=12.2.0-14+deb12u1 libstdc++6=12.2.0-14+deb12u1 \
        libpam-modules=1.5.2-6+deb12u3 libpam-modules-bin=1.5.2-6+deb12u3 \
        libpam-runtime=1.5.2-6+deb12u3 libpam0g=1.5.2-6+deb12u3 \
        libzstd1=1.5.4+dfsg2-5+deb12u1 zlib1g=1:1.2.13.dfsg-1+deb12u1 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 node \
    && useradd --uid 1000 --gid node --create-home --shell /bin/bash node \
    && rm -f /var/log/apt/history.log /var/log/apt/term.log /var/log/dpkg.log /var/cache/ldconfig/aux-cache
WORKDIR /app
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /usr/local/LICENSE /usr/local/LICENSE
COPY --from=build /runtime/ ./
COPY --chmod=0444 LICENSE NOTICE notices/memory-service.txt ./
RUN dpkg-query -W > /usr/local/share/memory-os-packages.tsv && test -s /usr/local/LICENSE
ENV NODE_ENV=production
USER node
EXPOSE 8787
ENTRYPOINT ["node", "services/memory/dist/cli.js"]
CMD ["start"]
