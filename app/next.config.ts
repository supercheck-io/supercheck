import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";

/**
 * Content Security Policy configuration
 * Self-hosting friendly: uses existing APP_URL/TRUSTED_ORIGINS for domain configuration
 *
 * Uses existing environment variables:
 * - APP_URL: Primary application URL (used for frame-ancestors)
 * - TRUSTED_ORIGINS: Additional trusted domains (comma-separated)
 * - SELF_HOSTED: When true, skips HSTS to support HTTP deployments
 */
function buildFrameAncestors(): string {
  const origins: string[] = ["'self'"];

  // Add APP_URL domain if set
  if (process.env.APP_URL) {
    try {
      const url = new URL(process.env.APP_URL);
      if (url.protocol === "https:" || url.protocol === "http:") {
        origins.push(url.origin);
      }
    } catch {
      // Invalid URL, skip
    }
  }

  // Add TRUSTED_ORIGINS if set
  if (process.env.TRUSTED_ORIGINS) {
    for (const candidate of process.env.TRUSTED_ORIGINS.split(",")) {
      try {
        const url = new URL(candidate.trim());
        if (url.protocol === "https:" || url.protocol === "http:") {
          origins.push(url.origin);
        }
      } catch {
        // Invalid URL, skip
      }
    }
  }

  return [...new Set(origins)].join(" ");
}

function buildContentSecurityPolicy(isDev: boolean): string {
  const developmentScriptSources = isDev ? " 'unsafe-eval' http:" : "";
  const developmentConnectSources = isDev ? " http: ws:" : "";

  return `
    default-src 'self';
    script-src 'self' 'unsafe-inline' https:${developmentScriptSources};
    style-src 'self' 'unsafe-inline' https:${isDev ? " http:" : ""};
    img-src 'self' blob: data: https:${isDev ? " http:" : ""};
    font-src 'self' data: https:${isDev ? " http:" : ""};
    connect-src 'self' https: wss:${developmentConnectSources};
    media-src 'self' blob: data: https:${isDev ? " http:" : ""};
    object-src 'none';
    frame-src 'self' https:${isDev ? " http:" : ""};
    frame-ancestors ${buildFrameAncestors()};
    worker-src 'self' blob:;
    child-src 'self' blob:;
    base-uri 'self';
    form-action 'self' https:${isDev ? " http:" : ""};
    manifest-src 'self';
  `
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * Security headers configuration
 * - HSTS enabled only when APP_URL explicitly uses HTTPS
 * - HTTP development and self-hosted deployments are not upgraded implicitly
 */
const isHttps = process.env.APP_URL?.startsWith("https://");
function buildSecurityHeaders(isDev: boolean) {
  return [
    {
      key: "Content-Security-Policy",
      value: buildContentSecurityPolicy(isDev),
    },
    {
      key: "X-DNS-Prefetch-Control",
      value: "on",
    },
    // HSTS only for HTTPS deployments that aren't self-hosted (or self-hosted with HTTPS)
    ...(isHttps
      ? [
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains; preload",
          },
        ]
      : []),
    {
      key: "X-Frame-Options",
      value: "SAMEORIGIN",
    },
    {
      key: "X-Content-Type-Options",
      value: "nosniff",
    },
    {
      key: "X-XSS-Protection",
      value: "0",
    },
    {
      key: "Referrer-Policy",
      value: "strict-origin-when-cross-origin",
    },
    {
      key: "Permissions-Policy",
      value: "camera=(), microphone=(), geolocation=(), interest-cohort=()",
    },
  ];
}

const createNextConfig = (phase: string): NextConfig => {
  const isDev = phase === PHASE_DEVELOPMENT_SERVER;

  const baseConfig: NextConfig = {
    /* config options here */
    output: "standalone",
    poweredByHeader: false,
    // PostHog posts to /relay/e/ (trailing slash); src/proxy.ts keeps the usual redirect for every other path.
    skipTrailingSlashRedirect: true,
    // Release builds with a Sentry token emit maps for upload; the Dockerfile deletes them afterwards.
    productionBrowserSourceMaps: process.env.SENTRY_SOURCEMAPS === "1",
    // Server Actions configuration - increase body size limit for document uploads
    // Default is 1MB, we need to support up to MAX_DOCUMENT_SIZE_MB (10MB default)
    experimental: {
      serverSourceMaps: process.env.SENTRY_SOURCEMAPS === "1",
      // The custom `webpack` hook below makes Next drop its build worker and compile
      // server, client and edge in one process; with source maps that ran out of
      // heap at 4 GB (release run 45015452580). Each compile now gets its own process.
      webpackBuildWorker: true,
      webpackMemoryOptimizations: true,
      serverActions: {
        bodySizeLimit: "12mb", // Slightly higher than MAX_DOCUMENT_SIZE_MB to account for encoding overhead
      },
    },
    serverExternalPackages: [
      "child_process",
      "fs",
      "path",
      "postgres",
      // One runtime copy, so Sentry's module patching (http, postgres, pino) and init state are shared.
      "@sentry/node",
      "bullmq",
      "@bull-board/api",
      "@bull-board/express",
      // Pino and its dependencies need to be external for Turbopack compatibility
      "pino",
      "pino-pretty",
      "pino-http",
      "thread-stream",
      // PDF processing libraries need to be external for server-side usage
      "unpdf",
      "@napi-rs/canvas",
      "canvas",
      // Document processing
      "mammoth",
      // Native image bindings (avatar re-encode)
      "sharp",
      // esbuild has native binaries - must be external for Webpack build
      "esbuild",
    ],
    images: {
      remotePatterns: [
        {
          protocol: "https",
          hostname: "**",
        },
      ],
      unoptimized: true,
    },
    // Security headers (only in production)
    ...(isDev
      ? {}
      : {
          headers: async () => [
            {
              source: "/:path*",
              headers: buildSecurityHeaders(isDev),
            },
          ],
        }),
    // Turbopack configuration (default in Next.js 16+)
    // Set root to __dirname to prevent incorrect workspace detection from parent package-lock.json
    // Docker builds use --webpack flag, so this only affects local dev
    turbopack: {
      root: __dirname,
      rules: {
        // Add any Turbopack-specific rules here if needed
      },
    },
    // Note: serverRuntimeConfig and publicRuntimeConfig are deprecated in Next.js 16
    // Use environment variables directly instead
  };

  // Only apply Webpack customizations in production (when not using Turbopack)
  if (!isDev) {
    baseConfig.webpack = (config, { isServer }) => {
      config.ignoreWarnings = [
        {
          module: /node_modules\/bullmq/,
          message:
            /Critical dependency: the request of a dependency is an expression/,
        },
        {
          module: /node_modules\/bullmq/,
          message: /the request of a dependency is an expression/,
        },
        {
          module: /node_modules\/kysely/,
          message:
            /Critical dependency: the request of a dependency is an expression/,
        },
      ];

      // Server-side only modules - no polyfills needed for client
      if (!isServer) {
        config.resolve.fallback = {
          ...config.resolve.fallback,
          crypto: false,
          buffer: false,
          stream: false,
        };
      }

      return config;
    };
  }

  return baseConfig;
};

export default createNextConfig;
