import { NextRequest } from "next/server";
import { isCredentialOwnerActive } from "@/lib/security/credential-owner";
import { headers } from "next/headers";
import { z } from "zod";
import { rethrowWithSafeCause } from "@/lib/log-safe-error";
import { auth } from "@/utils/auth";
import { ConsentRejectedError, submitConsent } from "@/lib/mcp/auth-api";
import { isSafeRedirectTarget } from "@/lib/mcp/redirect";
import { isImpersonatedSession } from "@/lib/rbac/middleware";
import { requireSameOriginRequest } from "@/lib/security/same-origin";
import { OrgPendingDeletionError, pendingDeletionResponse } from "@/lib/deletion/org-state";
import { logAuditEvent } from "@/lib/audit-logger";
import { createLogger } from "@/lib/logger/pino-config";
import { MCP_READ_SCOPE, MCP_SCOPES } from "@/lib/mcp/config";
import { guardMcpEnabled, mcpJson, readJsonBody } from "@/lib/mcp/http";
import {
  McpProjectAccessError,
  assertCanConnectProject,
  runWithConsentProject,
} from "@/lib/mcp/connect-project";

const logger = createLogger({ module: "mcp-consent" });

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  accept: z.boolean(),
  projectId: z.string().guid().optional(),
  // The scopes the user ticked. Required to approve; never taken from the request, which offers every scope.
  scopes: z.array(z.enum(MCP_SCOPES)).max(MCP_SCOPES.length).optional(),
  // The signed authorization request Better Auth put on the consent page URL.
  oauth_query: z.string().min(1).max(8192),
});

/**
 * POST /api/oauth/mcp/consent — the user's decision on the connect screen.
 *
 * Approving records which project the agent may use and which scopes the user ticked
 * (replacing any earlier grant for that project), then lets Better Auth issue the
 * authorization code for exactly those scopes; the redirect URL it returns goes back
 * to the client. Denying returns the client to its redirect URI with an error.
 */
export async function POST(request: NextRequest) {
  const disabled = guardMcpEnabled();
  if (disabled) return disabled;

  const crossOrigin = requireSameOriginRequest(request);
  if (crossOrigin) return crossOrigin;

  const requestHeaders = await headers();
  const session = await auth.api.getSession({ headers: requestHeaders }).catch(rethrowWithSafeCause);
  if (!session?.user || !isCredentialOwnerActive(session.user)) return mcpJson({ error: "authentication_required" }, 401);

  // A connection authorized while impersonating would belong to the impersonated
  // user and outlive the impersonation.
  if (await isImpersonatedSession()) {
    return mcpJson({ error: "impersonation_not_allowed" }, 403);
  }

  const raw = await readJsonBody(request);
  const parsed = raw ? bodySchema.safeParse(raw) : null;
  if (!parsed?.success) return mcpJson({ error: "invalid_request" }, 400);
  const { accept, projectId, scopes, oauth_query: oauthQuery } = parsed.data;

  // The code and the denial both go back to this URI. Refuse an unusable one now: once
  // consent is recorded, an undeliverable code would leave a connection the client never got.
  if (!isSafeRedirectTarget(new URLSearchParams(oauthQuery).get("redirect_uri"))) {
    return mcpJson({ error: "invalid_request" }, 400);
  }

  const userId = session.user.id;
  const params = new URLSearchParams(oauthQuery);
  const clientId = params.get("client_id");
  const requestedScopes = (params.get("scope") ?? "").split(" ").filter(Boolean);
  // offline_access is not a permission the user ticks: it keeps the session alive and follows the request.
  const grantedScopes = [...new Set([...(scopes ?? []), ...(requestedScopes.includes("offline_access") ? ["offline_access"] : [])])];

  if (accept) {
    // A token without mcp:read fails every call (insufficient_scope); never record such a connection.
    // Read cannot be unticked, and nothing the request did not offer can be granted.
    if (!scopes || !grantedScopes.includes(MCP_READ_SCOPE) || !grantedScopes.every((s) => requestedScopes.includes(s))) {
      return mcpJson({ error: "invalid_scope" }, 400);
    }
    if (!clientId) return mcpJson({ error: "invalid_request" }, 400);
    if (!projectId) return mcpJson({ error: "project_required" }, 400);
    try {
      await assertCanConnectProject(userId, projectId);
    } catch (error) {
      if (error instanceof McpProjectAccessError) return mcpJson({ error: "forbidden" }, 403);
      if (error instanceof OrgPendingDeletionError) return pendingDeletionResponse();
      throw error;
    }
  }

  try {
    // The chosen project reaches Better Auth through this call's own context, not shared
    // storage, so two approvals in flight (two tabs, one session) cannot read each other's.
    const result = accept && projectId
      ? await runWithConsentProject({ userId, projectId }, () => submitConsent({ headers: requestHeaders, accept: true, scope: grantedScopes.join(" "), oauthQuery }))
      : await submitConsent({ headers: requestHeaders, accept: false, oauthQuery });
    const url = result.url;
    if (!isSafeRedirectTarget(url)) return mcpJson({ error: "consent_failed" }, 502);

    await logAuditEvent({
      userId,
      action: accept ? "mcp_connection_approved" : "mcp_connection_denied",
      resource: "mcp_connection",
      resourceId: projectId,
      metadata: { projectId: projectId ?? null, ...(accept ? { scopes: grantedScopes } : {}) },
      success: true,
    });
    return mcpJson({ url });
  } catch (error) {
    logger.warn({ error: error instanceof Error ? error.name : "unknown" }, "MCP consent failed");
    // A rejected session is not an expired request: tell the screen to ask the user to sign in again.
    if (error instanceof ConsentRejectedError && error.status === 401) {
      return mcpJson({ error: "authentication_required" }, 401);
    }
    return mcpJson({ error: "consent_failed" }, 400);
  }
}
