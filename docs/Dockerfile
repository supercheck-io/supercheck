# Build from the repository root: docker build -f docs/Dockerfile .
FROM node:24-bookworm-slim@sha256:a5f4366e834695d5f363b920c104953a535d3a9864d1bdf74566a0ebe01daee5 AS builder
WORKDIR /app/docs
COPY docs/package.json docs/package-lock.json ./
COPY docs/next.config.mjs docs/source.config.ts ./
RUN npm ci --silent
COPY docs/ ./
COPY app/public/openapi.json /app/app/public/openapi.json
# The pricing page imports the plan catalog and its copy helpers from the app.
COPY app/src/lib/billing/plan-catalog.json app/src/lib/billing/trial-copy.ts app/src/lib/billing/pricing-copy.ts /app/app/src/lib/billing/
# Site analytics shares the PostHog privacy rules and the attribution sanitizer with the app.
COPY app/src/lib/analytics/posthog-privacy.ts app/src/lib/analytics/posthog-relay.ts /app/app/src/lib/analytics/
COPY app/src/lib/attribution.ts /app/app/src/lib/
# /changelog renders the repository changelog.
COPY CHANGELOG.md /app/CHANGELOG.md
RUN npm run build -- --webpack

# Next.js exports this site as static files; next start cannot serve it.
FROM nginx:stable-alpine@sha256:583b7f2fce1cdb8da5ad5c39ebd3c33b98b87d493190e548bdee1fa8c619c311 AS runner
COPY docs/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/docs/out /usr/share/nginx/html
EXPOSE 3000
