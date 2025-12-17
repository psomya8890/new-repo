FROM node:20 AS builder
WORKDIR /workspace

# Enable pnpm via corepack
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate

# Copy lockfiles and workspace manifests for better caching
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml* ./

# Increase network timeout and install workspace dependencies
RUN pnpm config set network-timeout 600000
RUN pnpm install --frozen-lockfile

# Copy full repository and build the server API package
COPY . .
RUN pnpm nx build server-api --with-deps=false

# Install production dependencies inside the built dist so runtime image is self-contained
RUN cd dist/packages/server/api \
    && (pnpm install --prod --frozen-lockfile --reporter=silent || npm install --omit=dev --legacy-peer-deps)

# Ensure entrypoint exists and is executable
RUN chmod +x ./docker-entrypoint.sh || true

FROM node:20-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000

# Create non-root user
RUN useradd --user-group --create-home --shell /bin/false appuser || true

# Copy built dist and entrypoint from builder
COPY --from=builder /workspace/dist ./dist
COPY --from=builder /workspace/docker-entrypoint.sh ./docker-entrypoint.sh

# Ensure entrypoint is executable and set correct ownership
RUN chmod +x ./docker-entrypoint.sh || true && chown -R appuser:appuser /app
USER appuser

EXPOSE ${PORT}
ENTRYPOINT ["./docker-entrypoint.sh"]
