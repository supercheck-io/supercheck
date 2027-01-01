import { NextRequest, NextResponse } from "next/server";
import { getAllowedCorsOriginPatterns, isCorsOriginAllowed } from "@/lib/cors";
import { getMcpAllowedOrigins, getMcpResourceUrl, MCP_RESOURCE_PATH } from "@/lib/mcp/config";
import { getEffectiveStatusPageDomain } from "@/lib/status-page-domain";
import { RELAY_PATH } from "@/lib/analytics/posthog-relay";
import { addressProblem, GENERATED_ADDRESS } from "@/lib/status-pages/address";

/**
 * Unified proxy for Next.js 16+
 * 
 * Handles both:
 * 1. CORS for API routes (migrated from middleware.ts)
 * 2. Status page subdomain and custom domain routing
 *
 * CORS Handling:
 * - Allows OpenAPI documentation playground to make requests from different origins
 * - Only applied to /api/* routes for allowed origins
 *
 * Status Page Routing:
 * - Detects generated subdomains (e.g., f134b5f9f2b048069deaf7cfb924a0b3.supercheck.io) and chosen addresses
 *   (e.g., harbor-goods.supercheck.io); the route handler looks the page up, and an unknown name is not found like a draft
 * - Detects custom domains (e.g., status.acmecorp.com)
 * - Rewrites to /status/[subdomain] for status page routes
 * - All authentication is handled by layout/route handlers
 *
 * Why this approach?
 * - Next.js 16+ requires single proxy file (no separate middleware.ts)
 * - Proxy stays fast and focused
 * - Auth logic in layout follows Next.js best practices
 * - Avoids proxy-induced redirect loops
 * - Database lookup for custom domains happens in route handler (not proxy)
 *
 * Performance considerations:
 * - Avoid database calls in proxy (blocks every request)
 * - Use simple string operations over regex where possible
 * - Cache expensive computations
 *
 * Security considerations:
 * - Validate all user inputs (hostname, pathname)
 * - Add security headers to responses
 * - Rate limiting should be handled at infrastructure level (Cloudflare, ALB, etc.)
 */

// ============================================================================
// CORS Configuration (migrated from middleware.ts)
// ============================================================================

/**
 * Handle CORS for API routes
 * Returns a response if CORS handling is complete, null if request should continue
 */
/**
 * The MCP endpoint answers only its own origin plus MCP_ALLOWED_ORIGINS, not the general CORS allow-list, so the
 * preflight advertises exactly what the route itself will accept.
 */
function isMcpOriginAllowed(origin: string): boolean {
  try {
    return origin === new URL(getMcpResourceUrl()).origin || getMcpAllowedOrigins().includes(origin);
  } catch {
    // MCP is not configured (no BETTER_AUTH_URL), so there is no resource origin to allow.
    return getMcpAllowedOrigins().includes(origin);
  }
}

function handleCors(request: NextRequest): NextResponse | null {
  const origin = request.headers.get('origin');
  const pathname = request.nextUrl.pathname;
  
  // Only apply CORS to API routes
  if (!pathname.startsWith('/api/')) {
    return null;
  }
  
  const allowed = !origin
    ? false
    : pathname === MCP_RESOURCE_PATH
      ? isMcpOriginAllowed(origin)
      : isCorsOriginAllowed(origin, getAllowedCorsOriginPatterns());
  
  // Handle preflight requests (OPTIONS)
  if (request.method === 'OPTIONS') {
    const response = new NextResponse(null, { status: 204 });
    
    if (allowed && origin) {
      response.headers.set('Access-Control-Allow-Origin', origin);
      response.headers.set('Access-Control-Allow-Credentials', 'true');
    }
    response.headers.set(
      'Access-Control-Allow-Methods',
      pathname === MCP_RESOURCE_PATH ? 'POST, OPTIONS' : 'GET, POST, PUT, PATCH, DELETE, OPTIONS'
    );
    if (pathname === MCP_RESOURCE_PATH) response.headers.set('Allow', 'POST, OPTIONS');
    response.headers.set(
      'Access-Control-Allow-Headers',
      pathname === MCP_RESOURCE_PATH
        ? 'Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id'
        : 'Authorization, Content-Type, Accept'
    );
    response.headers.set('Access-Control-Max-Age', '86400'); // Cache preflight for 24 hours
    response.headers.set(
      'Vary',
      'Origin, Access-Control-Request-Method, Access-Control-Request-Headers'
    );
    
    return response;
  }
  
  // For actual API requests, add CORS headers and pass through. Postgres text cannot hold NUL, so a filter or search
  // with one would end in a 500 in whichever route reads it: refuse it here.
  const response = request.nextUrl.search.includes("%00")
    ? NextResponse.json({ error: "Query parameters must not contain NUL characters" }, { status: 400 })
    : NextResponse.next();
  
  if (allowed && origin) {
    response.headers.set('Access-Control-Allow-Origin', origin);
    response.headers.set('Access-Control-Allow-Credentials', 'true');
  }
  response.headers.set('Vary', 'Origin');
  if (pathname === MCP_RESOURCE_PATH) {
    response.headers.set('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id');
  }
  
  return response;
}

// ============================================================================
// Status Page Routing Configuration
// ============================================================================

// Pre-compile regex patterns for performance
const PORT_PATTERN = /:\d+$/;
const STATUS_HOST_API = /^\/api\/(?:status-pages\/(?:[^/]+\/(?:rss|ical|badge)|unsubscribe(?:\/[^/]+)?)|assets\/status-pages\/.+)\/?$/;
const IPV4_PATTERN = /^(?:\d{1,3}\.){3}\d{1,3}$/;

// Cache for hostname parsing (simple LRU-style with max size)
const hostnameCache = new Map<string, string>();
const HOSTNAME_CACHE_MAX_SIZE = 100;
let cachedStatusPageDomain: string | null | undefined = undefined;

/**
 * Parse and sanitize hostname from request headers
 * Handles X-Forwarded-Host, Host header, and port stripping
 */
function getCleanHostname(request: NextRequest): string {
  // x-forwarded-host can be a comma-separated chain; the first entry is the client-facing host.
  const rawHostname = (
    request.headers.get("x-forwarded-host")?.split(",")[0].trim() ||
    request.headers.get("host") ||
    ""
  );

  // Check cache first
  if (hostnameCache.has(rawHostname)) {
    return hostnameCache.get(rawHostname)!;
  }

  // Remove port if present
  // A trailing dot is the same DNS name ("staging.example.com." == "staging.example.com").
  const cleanHostname = rawHostname.replace(PORT_PATTERN, "").toLowerCase().replace(/\.$/, "");

  // Cache with eviction
  if (hostnameCache.size >= HOSTNAME_CACHE_MAX_SIZE) {
    const firstKey = hostnameCache.keys().next().value;
    if (firstKey) hostnameCache.delete(firstKey);
  }
  hostnameCache.set(rawHostname, cleanHostname);

  return cleanHostname;
}

function getStatusPageDomainForRouting(): string | null {
  if (cachedStatusPageDomain !== undefined) {
    return cachedStatusPageDomain;
  }

  const domain = getEffectiveStatusPageDomain();
  cachedStatusPageDomain = domain ? domain.toLowerCase() : null;
  return cachedStatusPageDomain;
}

// The name of a status page from its hostname (production only: <generated or chosen>.supercheck.io)
function extractSubdomain(cleanHostname: string): string | null {
  if (!cleanHostname) {
    return null;
  }

  const statusPageDomain = getStatusPageDomainForRouting();

  if (!statusPageDomain || !cleanHostname.endsWith(statusPageDomain)) {
    return null;
  }

  // Extract subdomain by removing the status page domain
  // e.g., "f134b5f9f2b048069deaf7cfb924a0b3.supercheck.io" → "f134b5f9f2b048069deaf7cfb924a0b3"
  const domainSuffix = `.${statusPageDomain}`;
  if (!cleanHostname.endsWith(domainSuffix)) {
    return null;
  }

  const subdomain = cleanHostname.slice(0, -domainSuffix.length);

  // Ordinary service hostnames are reserved, so they are never a status page.
  return GENERATED_ADDRESS.test(subdomain) || addressProblem(subdomain) === null ? subdomain : null;
}

// Exact match only: a prefix check would treat "localhost.evil.com" as the main app.
function isLocalHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1";
}

// Check if hostname is a custom domain (not the main app domain)
function isCustomDomain(cleanHostname: string, appHostname: string): boolean {
  if (!cleanHostname || !appHostname) {
    return false;
  }

  // Not custom if it matches main app or is localhost
  if (cleanHostname === appHostname || isLocalHostname(cleanHostname)) {
    return false;
  }

  // Ignore hosts that are not plausible public DNS hostnames.
  // This prevents requests addressed to raw IPs or single-label hostnames from
  // being treated as custom-domain traffic.
  if (
    IPV4_PATTERN.test(cleanHostname) ||
    cleanHostname.includes(":") ||
    !cleanHostname.includes(".")
  ) {
    return false;
  }

  // Custom domains are valid if they don't match or belong to the status page domain namespace
  const statusPageDomain = getStatusPageDomainForRouting();
  if (!statusPageDomain) {
    return true;
  }

  // Use exact match + dot-prefix matching to avoid false negatives.
  // Without the dot prefix, "myexample.com".endsWith("example.com") would
  // incorrectly reject a valid custom domain.
  return (
    cleanHostname !== statusPageDomain &&
    !cleanHostname.endsWith(`.${statusPageDomain}`)
  );
}

/**
 * Get the main app hostname from APP_URL env variable
 * Cached for the duration of the process
 */
let cachedMainAppHostname: string | null | undefined = undefined;
function getMainAppHostname(): string | null {
  if (cachedMainAppHostname !== undefined) {
    return cachedMainAppHostname;
  }

  const appUrl =
    process.env.APP_URL ||
    process.env.NEXT_PUBLIC_APP_URL ||
    process.env.BETTER_AUTH_URL ||
    "http://localhost:3000";
  try {
    const url = new URL(appUrl);
    cachedMainAppHostname = url.hostname.toLowerCase();
  } catch {
    cachedMainAppHostname = null;
  }

  return cachedMainAppHostname;
}

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Fast path: Skip proxy for internal Next.js routes
  if (pathname.startsWith("/_next/")) {
    return NextResponse.next();
  }

  // next.config sets skipTrailingSlashRedirect for the PostHog relay; every other path keeps Next's 308 to the
  // canonical URL without the trailing slash. Paths outside the matcher (static files) no longer get it, which
  // only turns a redirect into a 404 for URLs like /robots.txt/.
  if (pathname.length > 1 && pathname.endsWith("/") && !pathname.startsWith(`${RELAY_PATH}/`)) {
    // A plain URL: NextURL would put the trailing slash back when the path is set.
    const url = new URL(request.nextUrl.href);
    url.pathname = pathname.replace(/\/+$/, "") || "/";
    return NextResponse.redirect(url, 308);
  }

  // Any name under the status page domain that is neither the app nor possibly a status page (e.g. "staging." or
  // "login." reaching us through the wildcard DNS record) must not serve the app or its API: it would be a
  // working look-alike of the real sign-in page. Checked before CORS so /api paths are covered too.
  const requestHost = getCleanHostname(request);
  const statusPageDomain = getStatusPageDomainForRouting();
  if (
    statusPageDomain &&
    requestHost.endsWith(`.${statusPageDomain}`) &&
    requestHost !== getMainAppHostname() &&
    !extractSubdomain(requestHost)
  ) {
    const response = new NextResponse("Not Found", { status: 404 });
    addSecurityHeaders(response);
    return response;
  }

  // Status page and custom-domain hosts get only the public status page API (feeds, unsubscribe, page assets),
  // never the rest of /api, so they cannot act as a second origin for sign-in or the authenticated API.
  if (
    pathname.startsWith("/api/") &&
    requestHost !== getMainAppHostname() &&
    (extractSubdomain(requestHost) || isCustomDomain(requestHost, getMainAppHostname() ?? ""))
  ) {
    // Served as-is (not rewritten under /status/...), keeping each route's own cache headers.
    if (STATUS_HOST_API.test(pathname)) return NextResponse.next();
    const response = new NextResponse("Not Found", { status: 404 });
    addSecurityHeaders(response);
    return response;
  }

  // Handle CORS for API routes first
  // This was migrated from middleware.ts as Next.js 16 requires single proxy file
  const corsResponse = handleCors(request);
  if (corsResponse) {
    return corsResponse;
  }

  // Get clean hostname efficiently
  const hostname = getCleanHostname(request);

  // Get main app hostname (cached)
  const mainAppHostname = getMainAppHostname();

  // Check if this is the main app domain
  const isMainApp =
    mainAppHostname &&
    (hostname === mainAppHostname || isLocalHostname(hostname));

  if (isMainApp) {
    // Main app domain, pass through to normal app routing
    return NextResponse.next();
  }

  // Try the names under the status page domain first
  const subdomain = extractSubdomain(hostname);
  if (subdomain) {
    const url = request.nextUrl.clone();

    if (pathname === "/") {
      url.pathname = `/status/${subdomain}`;
      const response = NextResponse.rewrite(url);
      addSecurityHeaders(response);
      return response;
    }

    const ownPrefix = `/status/${subdomain}`;
    // Boundary on "/": a longer id sharing this prefix is a different page.
    if (pathname === ownPrefix || pathname.startsWith(`${ownPrefix}/`)) {
      const response = NextResponse.next();
      addSecurityHeaders(response);
      return response;
    }

    url.pathname = `/status/${subdomain}${pathname}`;
    const response = NextResponse.rewrite(url);
    addSecurityHeaders(response);
    return response;
  }

  // Try custom domain routing
  // Custom domains will be validated against database in the route handler
  if (mainAppHostname && isCustomDomain(hostname, mainAppHostname)) {
    const url = request.nextUrl.clone();
    // Sanitize hostname for URL path (remove any unsafe characters)
    const safeHostname = hostname.replace(/[^a-zA-Z0-9.-]/g, "");

    if (pathname === "/") {
      url.pathname = `/status/custom-domain/${safeHostname}`;
      const response = NextResponse.rewrite(url);
      addSecurityHeaders(response);
      return response;
    }

    const ownPrefix = `/status/custom-domain/${safeHostname}`;
    // Boundary on "/": otherwise status.acme.com/status/custom-domain/status.acme.com.evil.io would serve another page.
    if (pathname === ownPrefix || pathname.startsWith(`${ownPrefix}/`)) {
      const response = NextResponse.next();
      addSecurityHeaders(response);
      return response;
    }

    url.pathname = `/status/custom-domain/${safeHostname}${pathname}`;
    const response = NextResponse.rewrite(url);
    addSecurityHeaders(response);
    return response;
  }

  // Pass through all other requests - auth is handled by layout/route handlers
  return NextResponse.next();
}

/**
 * Add security headers for status pages
 * These complement the headers set in next.config.ts
 */
function addSecurityHeaders(response: NextResponse): void {
  // Prevent MIME type sniffing
  response.headers.set("X-Content-Type-Options", "nosniff");
  // Prevent clickjacking (status pages should not be embedded)
  response.headers.set("X-Frame-Options", "DENY");
  // XSS protection (legacy, CSP is primary)
  response.headers.set("X-XSS-Protection", "1; mode=block");
  // Control referrer information
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  // Prevent caching of status pages (they show live data)
  response.headers.set(
    "Cache-Control",
    "no-store, no-cache, must-revalidate, proxy-revalidate"
  );
  response.headers.set("Pragma", "no-cache");
  response.headers.set("Expires", "0");
}

export const config = {
  matcher: [
    /*
     * Match all request paths except:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico, sitemap.xml, robots.txt (metadata files)
     * - Public folder files with common extensions
     */
    "/((?!_next/static|_next/image|favicon.ico|sitemap.xml|robots.txt|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|css|js|woff|woff2|ttf|eot)$).*)",
    // API paths always reach the proxy, even when they end in a file extension, so host checks apply to them.
    "/api/:path*",
  ],
};
