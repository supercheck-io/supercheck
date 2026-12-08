import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { isCredentialOwnerActive } from "@/lib/security/credential-owner";
import type { BetterAuthPlugin } from "better-auth";
import { jwt } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { registrationProblem } from "./client-metadata";
import { fetchClientMetadataResource as fetchMetadataOverNode } from "@better-auth/cimd/node";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import {
  MCP_ACCESS_TOKEN_TTL_SECONDS,
  MCP_PROJECT_CLAIM,
  MCP_OPTIONAL_SCOPES,
  MCP_READ_SCOPE,
  MCP_REFRESH_TOKEN_TTL_SECONDS,
  MCP_SCOPES,
} from "./config";

/**
 * Rejects registrations that are not public clients, or whose fields are unbounded
 * or unsafe to store (see registrationProblem).
 *
 * Open dynamic registration would otherwise mint confidential clients with a
 * secret for anyone who asks. MCP clients are public (PKCE, no secret), so
 * anything else is refused. Per RFC 7591 an omitted method means a confidential
 * client, so it is refused too.
 */
export function mcpRegistrationPolicy(): BetterAuthPlugin {
  return {
    id: "supercheck-mcp-registration-policy",
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.path === "/oauth2/register",
          handler: createAuthMiddleware(async (ctx) => {
            const method = (ctx.body as { token_endpoint_auth_method?: unknown } | undefined)
              ?.token_endpoint_auth_method;
            if (method !== "none") {
              throw new APIError("BAD_REQUEST", {
                error: "invalid_client_metadata",
                error_description:
                  'Only public clients can register: set token_endpoint_auth_method to "none"',
              });
            }
            // Registration is open to anyone and everything in it is stored and shown to users.
            const problem = registrationProblem(ctx.body);
            if (problem) {
              throw new APIError("BAD_REQUEST", { error: "invalid_client_metadata", error_description: problem });
            }
          }),
        },
      ],
    },
  };
}

/**
 * Binds every authorization request to the MCP server as its resource.
 *
 * A token is audience-bound to the resource it was requested for. Without one,
 * Better Auth issues an opaque token with no audience, which no resource server
 * here understands. RFC 8707 makes the parameter optional and some clients
 * (ChatGPT) omit it, so an omitted resource defaults to the MCP server; the token
 * endpoint then binds the code to the resource stored with it. Any other value
 * is refused up front, giving the client a clear error instead of a token that
 * never works.
 */
export function mcpAuthorizeRequiresResource(resource: string): BetterAuthPlugin {
  return {
    id: "supercheck-mcp-authorize-requires-resource",
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.path === "/oauth2/authorize",
          handler: createAuthMiddleware(async (ctx) => {
            // The authorize endpoint accepts GET (query) and POST (form body).
            const named = (source: unknown, key: string) => {
              const value = (source as Record<string, unknown> | undefined)?.[key];
              return value === undefined ? [] : Array.isArray(value) ? value : [value];
            };
            const post = (ctx as { method?: string }).method === "POST";
            // Approving (or continuing after sign-in) re-runs authorize in-process, with the consent or continue request
            // and the already-signed query, which the first pass bound to this resource. The consent route and Better
            // Auth's subset check govern the scope there: widening it again would grant what the user left unticked.
            // Better Auth routes /oauth2/authorize without a trailing slash (skipTrailingSlashes is off), so endsWith is exact.
            if (ctx.request && !new URL(ctx.request.url).pathname.endsWith("/oauth2/authorize")) return;
            // The provider reads the form body on POST and the query on GET, so only that part decides the resource.
            const values = named(post ? ctx.body : ctx.query, "resource");
            const elsewhere = named(post ? ctx.query : ctx.body, "resource");
            if (values.length > 1 || elsewhere.length > 0 || (values.length === 1 && values[0] !== resource)) {
              throw new APIError("BAD_REQUEST", {
                error: "invalid_target",
                error_description: `The resource parameter must be ${resource}`,
              });
            }
            // A named scope set without mcp:read would yield a token that is refused on every call.
            // An omitted scope becomes mcp:read below; the consent route re-checks the final set.
            const queryScope = named(ctx.query, "scope");
            const bodyScope = named(ctx.body, "scope");
            // The provider reads scope from the body on POST and the query on GET, so a scope in both is ambiguous:
            // the one checked here could differ from the one granted.
            if (queryScope.length > 0 && bodyScope.length > 0) {
              throw new APIError("BAD_REQUEST", {
                error: "invalid_scope",
                error_description: "The scope parameter must be sent in one place only",
              });
            }
            const scope = [...queryScope, ...bodyScope];
            if (scope.length > 0 && !scope.some((v) => typeof v === "string" && v.split(" ").includes(MCP_READ_SCOPE))) {
              throw new APIError("BAD_REQUEST", {
                error: "invalid_scope",
                error_description: `The scope parameter must include ${MCP_READ_SCOPE}`,
              });
            }
            // Every request offers the optional scopes, so the consent screen can show each permission and the user can
            // tick the ones they want; the consent route grants only what was ticked (an omitted scope means read only).
            // offline_access is always added: access tokens last 15 minutes, and some clients (ChatGPT) never ask for
            // it, so without a refresh token they would drop the connection after 15 minutes. Every client may hold
            // these scopes: registration stores the full allowed set, and no other way to create a client is exposed
            // (http-policy.ts).
            const requested = scope.length ? scope.join(" ").split(" ").filter(Boolean) : [MCP_READ_SCOPE];
            const widened = [...new Set([...requested, ...MCP_OPTIONAL_SCOPES, "offline_access"])].join(" ");
            // An omitted resource is added where the provider reads it, so it is stored with the code.
            const add = { ...(values.length ? {} : { resource }), scope: widened };
            return {
              context: post
                ? { body: { ...(ctx.body as object | undefined), ...add } }
                : { query: { ...(ctx.query as object | undefined), ...add } },
            };
          }),
        },
      ],
    },
  };
}

type ResolveProject = (input: { userId: string }) => Promise<string | undefined>;

/**
 * Refuses to record consent unless a project was chosen.
 *
 * Better Auth looks a consent up by (client, user, reference id). A consent with
 * no reference id would later cover every authorization request that also has
 * none, skipping the connect screen, and would yield a token that names no
 * project and could not be listed or disconnected. Approval over HTTP is already
 * refused; this guards the in-process path the connect screen uses, including a
 * lookup that failed or a choice that was cleared by a concurrent request.
 */
export function mcpConsentRequiresProject(resolve: ResolveProject): BetterAuthPlugin {
  return {
    id: "supercheck-mcp-consent-requires-project",
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.path === "/oauth2/consent",
          handler: createAuthMiddleware(async (ctx) => {
            if ((ctx.body as { accept?: unknown } | undefined)?.accept !== true) return;
            const session = await getSessionFromCtx(ctx);
            // No session is rejected by the consent endpoint itself.
            if (!session) return;
            const project = await resolve({ userId: session.user.id });
            if (!project) {
              throw new APIError("BAD_REQUEST", {
                error: "invalid_request",
                error_description: "Choose a project before approving",
              });
            }
          }),
        },
      ],
    },
  };
}

export interface McpAuthPluginOptions {
  /** Canonical MCP resource URL; access tokens are audience-bound to it. */
  resource: string;
  /** Accept unauthenticated Dynamic Client Registration (CIMD is always on). */
  dynamicRegistration: boolean;
  /**
   * The project being connected by the approval in progress, or undefined when
   * there is none. Consent is recorded against this value.
   */
  resolveProjectReference: ResolveProject;
  /**
   * How Client ID Metadata Documents are fetched. Defaults to Better Auth's Node
   * transport, which refuses private addresses, redirects and oversized bodies.
   * Replaceable so tests can serve documents without network access.
   */
  fetchClientMetadataResource?: ClientMetadataResourceFetch;
}

// Better Auth's own limit: a larger document passes through unchanged, so Better Auth still refuses it.
const MAX_METADATA_DOCUMENT_BYTES = 5 * 1024;

async function readBounded(response: Response, limit: number): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      // Not awaited: cancelling one branch of a cloned body settles only once the other branch is cancelled too.
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * Stores a metadata-document client as a public client when its document says it can be one.
 *
 * This server accepts only public clients (PKCE, no client authentication) and advertises only "none". ChatGPT's
 * document lists both "none" and "private_key_jwt" in `token_endpoint_auth_methods_supported` but names
 * "private_key_jwt" as its single `token_endpoint_auth_method`, which Better Auth stores. ChatGPT then picks "none"
 * from our metadata and sends no client assertion, so every token exchange was refused. A document that does not
 * list "none" is left untouched and still cannot complete a token exchange here.
 */
export function preferPublicClientAuthentication(fetchResource: ClientMetadataResourceFetch): ClientMetadataResourceFetch {
  return async (input, init) => {
    const response = await fetchResource(input, init);
    if (!response.ok) return response;
    const text = await readBounded(response.clone(), MAX_METADATA_DOCUMENT_BYTES).catch(() => null);
    if (text === null) return response;
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch {
      return response;
    }
    if (!document || typeof document !== "object" || Array.isArray(document)) return response;
    const metadata = document as Record<string, unknown>;
    const requested = input instanceof Request ? input.url : String(input);
    const supported = metadata.token_endpoint_auth_methods_supported;
    // Only the client's own document (not its JWKS or another resource) is rewritten.
    if (metadata.client_id !== requested) return response;
    // Only private_key_jwt (the CIMD default when unset) is relaxed; secret-based methods stay refused by Better Auth.
    const method = metadata.token_endpoint_auth_method;
    if (method !== undefined && method !== "private_key_jwt") return response;
    if (!Array.isArray(supported) || !supported.includes("none")) return response;
    // Signing keys only matter for private_key_jwt; a public client keeps none of them.
    const { jwks: _jwks, jwks_uri: _jwksUri, token_endpoint_auth_signing_alg: _alg, ...rest } = metadata;
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return new Response(JSON.stringify({ ...rest, token_endpoint_auth_method: "none" }), {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };
}

/**
 * OAuth 2.1 authorization server for the remote MCP server.
 *
 * - `jwt()` signs access tokens; `mcp()` is the OAuth provider and binds tokens
 *   to the MCP resource URL; `cimd()` accepts Client ID Metadata Documents.
 * - Scopes are `mcp:read` (read-only, required) and the optional `mcp:incidents:write` and `mcp:sre`, and only the
 *   authorization-code and refresh-token grants: there is no user-less
 *   (`client_credentials`) path.
 * - Consent is recorded per project via `consentReferenceId`, so a token can
 *   only ever act on the one project the user picked.
 * - Public clients only (PKCE).
 */
export function createMcpAuthPlugins(options: McpAuthPluginOptions) {
  return [
    // Signs access tokens. By default the plugin also adds a signed JWT of the
    // user (id, email, name) to every get-session response; nothing uses it and
    // it would sign on every authenticated request.
    jwt({ disableSettingJwtHeader: true }),
    mcpRegistrationPolicy(),
    mcpAuthorizeRequiresResource(options.resource),
    mcpConsentRequiresProject(options.resolveProjectReference),
    mcp({
      loginPage: "/sign-in",
      consentPage: "/oauth/consent",
      resource: options.resource,
      scopes: [...MCP_SCOPES],
      grantTypes: ["authorization_code", "refresh_token"],
      accessTokenExpiresIn: MCP_ACCESS_TOKEN_TTL_SECONDS,
      refreshTokenExpiresIn: MCP_REFRESH_TOKEN_TTL_SECONDS,
      allowDynamicClientRegistration: options.dynamicRegistration,
      allowUnauthenticatedClientRegistration: options.dynamicRegistration,
      // Coding agents register with a loopback redirect URI and often omit
      // application_type; infer "native" from it instead of rejecting them.
      clientRegistrationDefaultApplicationType: "infer",
      clientRegistrationAllowedScopes: [...MCP_SCOPES],
      // Better Auth stores every dynamic or CIMD client with these defaults plus the allowed scopes, so each client may
      // be granted every scope; what a connection gets is decided on the consent screen, not at registration.
      clientRegistrationDefaultScopes: [MCP_READ_SCOPE],
      postLogin: {
        // The project is chosen on the consent screen itself, so no extra
        // redirect happens between sign-in and consent.
        page: "/oauth/consent",
        shouldRedirect: () => false,
        consentReferenceId: ({ user }) =>
          options.resolveProjectReference({ userId: user.id }),
      },
      customAccessTokenClaims: ({ referenceId, user }) => {
        if (!isCredentialOwnerActive(user ? { banned: user.banned, banExpires: user.banExpires } : null)) {
          throw new APIError("FORBIDDEN", {
            error: "access_denied",
            error_description: "Account is suspended or unavailable",
          });
        }
        return { [MCP_PROJECT_CLAIM]: referenceId ?? null };
      },
    }),
    cimd({
      fetchClientMetadataResource: preferPublicClientAuthentication(
        options.fetchClientMetadataResource ?? fetchMetadataOverNode,
      ),
      metadataProfile: "mcp-2026-07-28",
    }),
  ];
}
