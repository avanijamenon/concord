# Concord server. Build: docker build -t concord . — run: see docs/deploy.md.
FROM node:22-bookworm-slim

WORKDIR /app
# Workspace manifests first, so dependency layers are cached across code changes.
COPY package.json package-lock.json tsconfig.base.json .npmrc ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/cli/package.json packages/cli/
RUN npm ci -w @concord/server -w @concord/shared --include-workspace-root --no-audit --no-fund

COPY packages/shared packages/shared
COPY packages/server packages/server

# Bake the embedding model into the image.
WORKDIR /app/packages/server
RUN node --import tsx src/prefetch-model.ts

ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
EXPOSE 8080
USER node
# Apply the schema with: node --import tsx src/db/setup.ts (fly.toml runs it on every deploy).
CMD ["node", "--import", "tsx", "src/main.ts"]
