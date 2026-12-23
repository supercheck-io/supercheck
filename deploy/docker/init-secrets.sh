#!/bin/bash
# Supercheck Self-Hosted Setup Script
# Generates secure secrets and prepares environment for first run
#
# Usage:
#   ./init-secrets.sh              # Create .env with auto-generated secrets
#   ./init-secrets.sh --force      # Overwrite .env: new secrets cannot open an existing install's data

set -e

# .env holds every secret: never create it world-readable, even briefly.
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# SUPERCHECK_ENV_FILE lets a caller (install.sh) build the file atomically.
ENV_FILE="${SUPERCHECK_ENV_FILE:-${SCRIPT_DIR}/.env}"

# Colors for output
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

echo -e "${BLUE}╔═══════════════════════════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║            Supercheck Self-Hosted Setup                       ║${NC}"
echo -e "${BLUE}╚═══════════════════════════════════════════════════════════════╝${NC}"
echo ""

# Check if .env already exists
if [ -f "$ENV_FILE" ] && [ "$1" != "--force" ]; then
    echo -e "${YELLOW}⚠️  .env file already exists at: ${ENV_FILE}${NC}"
    echo -e "   Use ${GREEN}./init-secrets.sh --force${NC} to regenerate"
    echo ""
    exit 0
fi

# The execution sandbox is Linux-only. Warn here, before secrets are generated,
# so a user on macOS/Windows finds out now rather than after setup-k3s.sh fails.
# Generating .env on a different machine and copying it to the server is fine.
if [ "$(uname -s)" != "Linux" ]; then
    echo -e "${YELLOW}⚠️  This host is $(uname -s), not Linux.${NC}"
    echo -e "   Supercheck's execution sandbox requires Linux (Ubuntu 22.04+, Debian 12+)."
    echo -e "   setup-k3s.sh will refuse to run here."
    echo -e "   Secrets can still be generated, but continue on a Linux server."
    echo ""
fi

# Generate secure random secrets
generate_secret() {
    local s
    s="$(openssl rand -hex "$1" 2>/dev/null || od -An -tx1 -N "$1" /dev/urandom | tr -d ' \n')"
    # Never write a short or blank secret (no openssl and no od).
    if [ "${#s}" -ne $(($1 * 2)) ]; then
        echo "Could not generate a random secret: install openssl and re-run." >&2
        exit 1
    fi
    printf '%s' "$s"
}

echo -e "${GREEN}🔐 Generating secure secrets...${NC}"

# Better Auth recommends 32 random bytes. Hex encoding produces a 64-character
# secret with enough entropy to avoid weak-secret warnings.
BETTER_AUTH_SECRET=$(generate_secret 32)
SECRET_ENCRYPTION_KEY=$(generate_secret 16)
DB_PASSWORD=$(generate_secret 16)
REDIS_PASSWORD=$(generate_secret 16)
S3_ACCESS_KEY=$(generate_secret 16)
S3_SECRET_KEY=$(generate_secret 32)

# Create .env file. Remove any existing file first (--force): truncating a 644 file in place
# would write the new secrets into a world-readable file until the chmod below.
rm -f "$ENV_FILE"
cat > "$ENV_FILE" << EOF
# ============================================================
# Supercheck Self-Hosted Configuration
# Generated: $(date -u +"%Y-%m-%dT%H:%M:%SZ")
# ============================================================

# ────────────────────────────────────────────────────────────
# MODE: Self-hosted
# ────────────────────────────────────────────────────────────
SELF_HOSTED=true

# Registration Controls (email/password)
# Set to false to allow signup by invitation only
SIGNUP_ENABLED=true
# Optional allowlist for signup domains (comma-separated)
# ALLOWED_EMAIL_DOMAINS=acme.com,acme.org
ALLOWED_EMAIL_DOMAINS=

# ────────────────────────────────────────────────────────────
# OPTIONAL: OAuth Provider (GitHub / Google / Apple)
# ────────────────────────────────────────────────────────────
# GitHub OAuth (https://github.com/settings/developers)
# - Homepage URL: http://localhost:3000 (or your domain)
# - Callback URL: http://localhost:3000/api/auth/callback/github
GITHUB_CLIENT_ID=
GITHUB_CLIENT_SECRET=

# Google OAuth (https://console.cloud.google.com/apis/credentials)
# - Redirect URI: http://localhost:3000/api/auth/callback/google
# GOOGLE_CLIENT_ID=
# GOOGLE_CLIENT_SECRET=

# Sign in with Apple (https://developer.apple.com/account/resources), needs an HTTPS domain
# - Return URL: https://your-domain/api/auth/callback/apple
# APPLE_CLIENT_ID=
# APPLE_TEAM_ID=
# APPLE_KEY_ID=
# APPLE_PRIVATE_KEY=

# ────────────────────────────────────────────────────────────
# OPTIONAL: Domain Configuration (for HTTPS deployment)
# ────────────────────────────────────────────────────────────
# Uncomment and set these for production HTTPS with the main Compose file
# COMPOSE_PROFILES=https
# APP_DOMAIN=app.yourdomain.com
# ACME_EMAIL=admin@yourdomain.com
# STATUS_PAGE_DOMAIN=yourdomain.com        # Reserved namespace for default status page URLs ([uuid].STATUS_PAGE_DOMAIN)
# STATUS_PAGE_HIDE_BRANDING=false    # Set to true to hide the public status page branding footer globally

# ────────────────────────────────────────────────────────────
# OPTIONAL: Colocated Private Agent (register it in Admin → Private Agents first)
# Add private-agent to COMPOSE_PROFILES (for example: https,private-agent).
# PRIVATE_AGENT_ID=
# PRIVATE_AGENT_TOKEN=
# SUPERCHECK_API_URL=http://app:3000  # Internal app origin; remote agents use HTTPS.

# AUTO-GENERATED: Security Secrets (do not modify)
# ────────────────────────────────────────────────────────────
BETTER_AUTH_SECRET=${BETTER_AUTH_SECRET}
SECRET_ENCRYPTION_KEY=${SECRET_ENCRYPTION_KEY}
DB_PASSWORD=${DB_PASSWORD}
REDIS_PASSWORD=${REDIS_PASSWORD}

# Database connection
DATABASE_URL=postgresql://postgres:${DB_PASSWORD}@postgres:5432/supercheck
DB_HOST=postgres
DB_PORT=5432
DB_USER=postgres
DB_NAME=supercheck

# Redis connection
REDIS_HOST=redis
REDIS_PORT=6379
# REDIS_TLS_ENABLED=false

# S3 (RustFS) credentials (auto-generated)
AWS_ACCESS_KEY_ID=${S3_ACCESS_KEY}
AWS_SECRET_ACCESS_KEY=${S3_SECRET_KEY}
S3_ENDPOINT=http://rustfs:9000

# ────────────────────────────────────────────────────────────
# OPTIONAL: Email Notifications (SMTP)
# ────────────────────────────────────────────────────────────
# Required for alerts and team invitations
# SMTP_HOST=smtp.gmail.com
# SMTP_PORT=587
# SMTP_USER=your-email@gmail.com
# SMTP_PASSWORD=your-app-password
# SMTP_FROM_EMAIL=notifications@yourdomain.com
# SMTP_SECURE=false

# ────────────────────────────────────────────────────────────
# OPTIONAL: AI Features & AI SRE
# ────────────────────────────────────────────────────────────
# AI SRE is enabled by default with a configured AI provider; automatic
# alert-triggered triage is off by default.
# Optional deployment-wide controls (shared by app and worker):
# SRE_ENABLED=false           # Disable AI SRE requests and automation
# SRE_AUTOMATION_ENABLED=true # Opt in to alert-triggered triage (may incur AI costs)
# DEVICE_AUTH_ENABLED=true # Let the CLI sign in through the browser (supercheck login)

# OpenAI (default provider)
# AI_PROVIDER=openai
# AI_MODEL=gpt-6-luna
# OPENAI_API_KEY=sk-your-api-key

# Other providers: set AI_MODEL to a model ID your provider account offers.
# Anthropic
# AI_PROVIDER=anthropic
# AI_MODEL=your-model-id
# ANTHROPIC_API_KEY=sk-ant-your-key

# Google Gemini
# AI_PROVIDER=gemini
# AI_MODEL=your-model-id
# GOOGLE_GENERATIVE_AI_API_KEY=your-key

# Azure OpenAI
# AI_PROVIDER=azure
# AI_MODEL=your-model-id
# AZURE_RESOURCE_NAME=your-resource
# AZURE_API_KEY=your-key
# AZURE_OPENAI_DEPLOYMENT=your-deployment

# DeepSeek V4.1 Flash (optional; review data handling before enabling)
# AI_PROVIDER=deepseek
# AI_MODEL=deepseek-flash
# DEEPSEEK_API_KEY=your-deepseek-api-key

# OpenRouter (400+ models)
# AI_PROVIDER=openrouter
# AI_MODEL=deepseek/deepseek-v4.1-flash-1214   (default; zero-retention routing; DeepSeek and other non-listed vendors via DeepInfra, Fireworks, Together and BaseTen only)
# OPENROUTER_API_KEY=sk-or-your-key

# ────────────────────────────────────────────────────────────
# OPTIONAL: Worker Scaling
# ────────────────────────────────────────────────────────────
# WORKER_REPLICAS=1            # Number of worker containers (docker compose only)
# RUNNING_CAPACITY=1           # App-side gate: max concurrent test runs (set equal to WORKER_REPLICAS)

# ────────────────────────────────────────────────────────────
# OPTIONAL: UI Configuration
# ────────────────────────────────────────────────────────────
# SHOW_COMMUNITY_LINKS=true

# ────────────────────────────────────────────────────────────
# OPTIONAL: Advanced Configuration
# ────────────────────────────────────────────────────────────
# Test execution settings
# TEST_EXECUTION_TIMEOUT_MS=300000
# JOB_EXECUTION_TIMEOUT_MS=3600000
# CONTAINER_CPU_LIMIT=1.5
# CONTAINER_MEMORY_LIMIT_MB=2048

# Playwright settings
# PLAYWRIGHT_RETRIES=1
# PLAYWRIGHT_TRACE=retain-on-failure
# PLAYWRIGHT_SCREENSHOT=on
# PLAYWRIGHT_VIDEO=retain-on-failure

# Organization limits
# MAX_DOCUMENT_SIZE_MB=10
# MAX_DOCUMENTS_PER_PROJECT=100
EOF

chmod 600 "$ENV_FILE"
echo -e "${GREEN}✅ Created .env file at: ${ENV_FILE}${NC}"
echo ""
echo -e "${YELLOW}📋 Next steps:${NC}"
echo ""
echo -e "   1. Review optional integrations in .env (SMTP, AI, OAuth):"
echo -e "      ${BLUE}nano .env${NC}"
echo -e "      Set up SMTP for email notifications, AI provider for AI features, or OAuth for social login.${NC}"
echo ""
echo -e "   2. Install local K3s + gVisor:"
echo -e "      ${BLUE}sudo bash setup-k3s.sh${NC}"
echo ""
echo -e "   3. Start Supercheck:"
echo -e "      ${BLUE}sudo docker compose up -d --wait --wait-timeout 300${NC}"
echo -e "      Then check health:"
echo -e "      ${BLUE}curl --fail --silent --show-error http://localhost:3000/api/health${NC}"
echo ""
echo -e "   4. Access at:"
echo -e "      ${BLUE}http://localhost:3000${NC}"
echo -e "      Create your first account with email/password"
echo ""
echo -e "${GREEN}═══════════════════════════════════════════════════════════════${NC}"
