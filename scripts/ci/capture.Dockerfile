FROM node:24.22.3-bookworm@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN corepack enable && pnpm install --frozen-lockfile --ignore-scripts && \
    PLAYWRIGHT_BROWSERS_PATH=/browsers pnpm exec playwright install --with-deps --only-shell chromium
COPY scripts scripts
COPY .factory .factory
RUN git init -b main && git add .factory && \
    git -c user.name=fixture -c user.email=fixture@example.org commit -m fixture && \
    git remote add origin . && git fetch origin main && git remote set-head origin main && \
    chown node /app && chown -R node /app/.git
ENV FACTORY_PRODUCT_DIR=/app
ENV PLAYWRIGHT_BROWSERS_PATH=/browsers HOME=/tmp FACTORY_SCRATCH=/tmp FACTORY_HOME=/tmp/factory
USER node
ENTRYPOINT ["node", "scripts/ci/capture-inbox.ts"]
