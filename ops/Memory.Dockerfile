# The release builder uses the Linux amd64 Node and native pnpm distributions.
FROM debian:bookworm-20261123-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS runtime-base
# Drop build-time package logs and the auxiliary loader cache in the install layer.
RUN apt-get -o APT::Update::Error-Mode=any update \
    && apt-get install -y --no-install-recommends --no-remove \
        libc6=2.36-9+deb12u15 libc-bin=2.36-9+deb12u15 \
        bsdutils=1:2.38.1-5+deb12u4 libblkid1=2.38.1-5+deb12u4 \
        libmount1=2.38.1-5+deb12u4 libsmartcols1=2.38.1-5+deb12u4 \
        libuuid1=2.38.1-5+deb12u4 mount=2.38.1-5+deb12u4 \
        util-linux=2.38.1-5+deb12u4 util-linux-extra=2.38.1-5+deb12u4 \
        libatomic1=12.2.0-14+deb12u1 libstdc++6=12.2.0-14+deb12u1 \
        libpam-modules=1.5.2-6+deb12u3 libpam-modules-bin=1.5.2-6+deb12u3 \
        libpam-runtime=1.5.2-6+deb12u3 libpam0g=1.5.2-6+deb12u3 \
        libzstd1=1.5.4+dfsg2-5+deb12u1 zlib1g=1:1.2.13.dfsg-1+deb12u1 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 node \
    && useradd --uid 1000 --gid node --create-home --shell /bin/bash node \
    && rm -f /var/log/apt/history.log /var/log/apt/term.log /var/log/dpkg.log \
        /var/log/alternatives.log /var/cache/ldconfig/aux-cache

FROM runtime-base AS distributions
ARG TARGETOS
ARG TARGETARCH
RUN if [ "$TARGETOS/$TARGETARCH" != linux/amd64 ]; then \
      printf '%s\n' 'Build the LucidLLM Memory release image with --platform=linux/amd64.' >&2; exit 1; \
    fi
# The digests were verified against the signed Node release and signed npm registry package.
ADD --checksum=sha256:dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937 https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.gz /tmp/node.tar.gz
ADD --checksum=sha256:2ba135c7cf9c8d7f07760309b153ccc38be7c9048501bc907d8db1206ab813a5 https://registry.npmjs.org/@pnpm/exe.linux-x64/-/exe.linux-x64-12.28.0.tgz /tmp/pnpm.tgz
RUN --network=none mkdir -p /usr/local/bin \
    && tar -xOzf /tmp/node.tar.gz node-v24.24.0-linux-x64/bin/node > /usr/local/bin/node \
    && tar -xOzf /tmp/node.tar.gz node-v24.24.0-linux-x64/LICENSE > /usr/local/LICENSE \
    && tar -xOzf /tmp/pnpm.tgz package/pnpm > /usr/local/bin/pnpm \
    && chmod 0555 /usr/local/bin/node /usr/local/bin/pnpm \
    && printf '%s\n' \
        '33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f  /usr/local/bin/node' \
        '0d3371e921ea91519c5fb046f169eb2fb3ac3a9cee53d06a7e87604425dc491b  /usr/local/LICENSE' \
        'e6259a7850e549e2b2c0bc8bdb9893dc569a7180fecb5ec2c18bf7f8eb636d73  /usr/local/bin/pnpm' \
        | sha256sum --check --strict - \
    && test "$(node --version)" = v24.24.0 \
    && test "$(node -p process.versions.zstd)" = 1.6.0 \
    && test "$(pnpm --version)" = 12.28.0

FROM runtime-base AS native-tools
WORKDIR /work
COPY --from=distributions /usr/local/bin/node /usr/local/bin/pnpm /usr/local/bin/
COPY package.json package-lock.json ./
COPY ops/pnpm-lock.yaml ops/pnpm-workspace.yaml ops/pnpm-lock.sha256 ./
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/core/package.json ./packages/core/
COPY packages/server/package.json ./packages/server/
COPY services/memory/package.json ./services/memory/
# A change to the canonical npm lock requires a new verified pnpm projection.
RUN sha256sum --check --strict pnpm-lock.sha256 \
    && ! command -v npm && ! command -v npx
ENV CI=true XDG_CACHE_HOME=/verified-metadata

FROM native-tools AS verified-store
RUN pnpm --filter . --filter ./packages/contracts --filter ./packages/core --filter ./packages/server --filter ./services/memory \
    install --frozen-lockfile --ignore-scripts --registry https://registry.npmjs.org/ --store-dir /verified-store --reporter append-only

FROM native-tools AS build
COPY --from=verified-store /verified-store /verified-store
COPY --from=verified-store /verified-metadata /verified-metadata
COPY tsconfig.base.json ./
COPY packages/contracts/ ./packages/contracts/
COPY packages/core/ ./packages/core/
COPY packages/server/ ./packages/server/
COPY services/memory/ ./services/memory/
COPY notices/memory-service-npm.json ./notices/
COPY ops/discover-runtime.mjs ops/assemble-runtime.mjs ./ops/
RUN --network=none pnpm --filter . --filter ./packages/contracts --filter ./packages/core --filter ./packages/server --filter ./services/memory \
    install --offline --frozen-lockfile --ignore-scripts --registry https://registry.npmjs.org/ --store-dir /verified-store --reporter append-only \
    && pnpm --filter '@lucidllm/memory-service...' list --prod --json --depth Infinity > /tmp/service-deps.json \
    && node ops/discover-runtime.mjs /tmp/service-deps.json /tmp/runtime-source-map.json \
    && for workspace in packages/contracts packages/core packages/server services/memory; do \
      test "$(node -p "require('./$workspace/package.json').scripts.build")" = "tsc -p tsconfig.json" \
      && (cd "$workspace" && node /work/node_modules/typescript/bin/tsc -p tsconfig.json) || exit 1; \
    done \
    && cp -r packages/server/migrations packages/server/dist/migrations \
    && node ops/assemble-runtime.mjs /tmp/runtime-source-map.json \
    && chmod -R a+rX /runtime

FROM runtime-base AS runtime
WORKDIR /app
COPY --from=distributions /usr/local/bin/node /usr/local/bin/node
COPY --from=distributions /usr/local/LICENSE /usr/local/LICENSE
COPY --from=build /runtime/ ./
COPY --chmod=0444 LICENSE NOTICE notices/memory-service.txt ./
RUN dpkg-query -W > /usr/local/share/memory-os-packages.tsv && test -s /usr/local/LICENSE
ENV NODE_ENV=production
USER node
EXPOSE 8787
ENTRYPOINT ["node", "services/memory/dist/cli.js"]
CMD ["start"]
