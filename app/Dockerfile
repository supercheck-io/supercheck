ARG SUPERCHECK_BUILD_SHA=unknown

# Use platform-agnostic base image with pinned LTS version for reproducible builds
# Node 24.x LTS for compatibility with @noble/hashes and other modern packages
FROM node:24-bookworm-slim@sha256:a5f4366e834695d5f363b920c104953a535d3a9864d1bdf74566a0ebe01daee5 AS base

# Install system dependencies in base stage for better layer caching
RUN apt-get update && apt-get install -y \
    postgresql-client \
    bash \
    ca-certificates \
    cron \
    curl \
    && rm -rf /var/lib/apt/lists/*

# Install all dependencies (including dev) needed for building
FROM base AS deps-all
WORKDIR /app

# Copy package files
COPY package.json package-lock.json* ./

# Install all dependencies with better caching
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    npm ci --legacy-peer-deps --no-audit --no-fund

# Install production dependencies only for runtime
FROM base AS deps-prod
WORKDIR /app

# Copy package files
COPY package.json package-lock.json* ./

# Install production dependencies with better caching
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    npm ci --omit=dev --legacy-peer-deps --no-audit --no-fund

# Rebuild the source code only when needed
FROM base AS builder
WORKDIR /app
COPY --from=deps-all /app/node_modules ./node_modules
COPY . .

# Build the Next.js application
# Note: CHATWOOT_* variables are read at runtime via /api/config/chatwoot (not build-time)
# 6 GB: the release build (Sentry source maps) peaked above 4 GB and OOMed in run
# 45015452580; it needs about 5 GB per build worker. Release builds run one
# platform per 16 GB runner (arm64 natively), which leaves headroom above this cap.
ENV NODE_OPTIONS="--max-old-space-size=6144"
ENV NODE_ENV=production
ARG NEXT_PUBLIC_SOURCE_URL=https://github.com/supercheck-io/supercheck
ENV NEXT_PUBLIC_SOURCE_URL=${NEXT_PUBLIC_SOURCE_URL}
ARG NEXT_PUBLIC_SUPERCHECK_VERSION
ENV NEXT_PUBLIC_SUPERCHECK_VERSION=${NEXT_PUBLIC_SUPERCHECK_VERSION}

# Build with standalone output and static optimization
# Use --webpack flag because Next.js 16 defaults to Turbopack, but ARM64 cross-compilation
# uses WASM fallback which doesn't support turbo.createProject
# Scope the non-sensitive placeholder to the build command so it is not persisted
# in an image layer or mistaken for a runtime credential by image scanners.
# Source maps are emitted only for the Sentry upload below (SENTRY_SOURCEMAPS=1 in
# the release workflow when a Sentry token exists); they never reach the runner.
ARG SENTRY_SOURCEMAPS=0
ENV SENTRY_SOURCEMAPS=${SENTRY_SOURCEMAPS}
RUN BETTER_AUTH_SECRET=build-time-placeholder-will-be-overridden-at-runtime \
    npm run build:webpack

# Upload source maps to Sentry, then delete every map. The token comes from a
# BuildKit secret and lives only inside this RUN (never an ARG, ENV or layer).
# Without the secret (self-hosted and fork builds) this only deletes maps.
# Standalone holds traced copies of the server bundles, so the injected copies
# (with debug IDs) replace them.
ARG SENTRY_ORG
ARG SENTRY_PROJECT
# Changes per CI attempt so a cached layer never skips a retried upload (secrets are not part of the cache key).
ARG SENTRY_UPLOAD_ATTEMPT
RUN --mount=type=secret,id=sentry_auth_token \
    set -e; \
    token="$(cat /run/secrets/sentry_auth_token 2>/dev/null || true)"; \
    if [ "$SENTRY_SOURCEMAPS" = "1" ] && [ -n "$token" ] && [ -n "$NEXT_PUBLIC_SUPERCHECK_VERSION" ]; then \
      export SENTRY_AUTH_TOKEN="$token" SENTRY_ORG SENTRY_PROJECT; \
      npx --yes @sentry/cli@3.8.2 sourcemaps inject .next/static .next/server; \
      (cd .next/server && find . -name '*.js' -exec sh -c 'for f; do if [ -f "../standalone/.next/server/$f" ]; then cp "$f" "../standalone/.next/server/$f"; fi; done' sh {} +); \
      npx --yes @sentry/cli@3.8.2 sourcemaps upload --release "$NEXT_PUBLIC_SUPERCHECK_VERSION" .next/static .next/server \
        || echo "WARNING: Sentry source map upload failed; release continues without symbolication"; \
    fi; \
    find .next -name '*.map' -type f -delete

# Production image, copy all the files and run next
FROM base AS runner
ARG SUPERCHECK_BUILD_SHA
# Server code reads the version at runtime (Sentry release), not only the client bundle.
ARG NEXT_PUBLIC_SUPERCHECK_VERSION
WORKDIR /app

# Add OCI labels to link package to repository
LABEL org.opencontainers.image.source=https://github.com/supercheck-io/supercheck
LABEL org.opencontainers.image.licenses="AGPL-3.0-only"
LABEL org.opencontainers.image.title="Supercheck App"
LABEL org.opencontainers.image.description="Next.js frontend service for Supercheck - A comprehensive automation & monitoring platform for modern apps. Includes dashboard, job scheduling, test execution, and monitoring capabilities with multi-tenant support."

ENV NODE_ENV=production
ENV SUPERCHECK_BUILD_SHA=${SUPERCHECK_BUILD_SHA}
ENV NEXT_PUBLIC_SUPERCHECK_VERSION=${NEXT_PUBLIC_SUPERCHECK_VERSION}

# Create user
RUN groupadd --system --gid 1001 nodejs && \
    useradd --system --uid 1001 --gid nodejs nextjs

# Create necessary directories with proper permissions
RUN mkdir -p /home/nextjs/.npm && \
    chown -R nextjs:nodejs /home/nextjs && \
    chown -R nextjs:nodejs /app

# Copy standalone build (includes server.js and minimal node_modules)
# Next.js 16 places standalone output directly in .next/standalone/ (no WORKDIR mirroring)
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/public ./public

# Copy additional production dependencies needed for migrations/scripts
# These are merged with standalone's node_modules (standalone doesn't include all deps)
COPY --from=deps-prod --chown=nextjs:nodejs /app/node_modules ./node_modules

# Copy package.json for scripts that may need it (like npm run commands in dev fallback)
COPY --from=builder --chown=nextjs:nodejs /app/package.json ./package.json
COPY --from=builder --chown=nextjs:nodejs /app/LICENSE /app/NOTICE ./

# Copy migration files, scripts, and bootstrap admin script
COPY --from=builder --chown=nextjs:nodejs /app/src/db ./src/db
COPY --from=builder --chown=nextjs:nodejs /app/src/lib ./src/lib
COPY --from=builder --chown=nextjs:nodejs /app/src/utils ./src/utils
COPY --from=builder --chown=nextjs:nodejs /app/src/types ./src/types
COPY --from=builder --chown=nextjs:nodejs /app/scripts ./scripts
COPY --from=builder --chown=nextjs:nodejs /app/drizzle.config.ts ./drizzle.config.ts
COPY --from=builder --chown=nextjs:nodejs /app/drizzle.config.json ./drizzle.config.json
COPY --from=builder --chown=nextjs:nodejs /app/tsconfig.json ./tsconfig.json

# Make scripts executable
RUN chmod +x ./scripts/start.sh ./scripts/db-migrate.js

# Set npm to not use cache and set proper environment
RUN mkdir -p /tmp/.npm && \
    chown -R nextjs:nodejs /tmp/.npm && \
    chown -R nextjs:nodejs /app

USER nextjs

# Set npm to not use cache and use tmp directory
ENV NPM_CONFIG_CACHE=/tmp/.npm
ENV NPM_CONFIG_NO_CACHE=true

EXPOSE 3000

ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

# Use the simplified start script which handles migrations and startup
CMD ["./scripts/start.sh"]
