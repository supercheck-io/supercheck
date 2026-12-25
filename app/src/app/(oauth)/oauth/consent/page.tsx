import { headers } from "next/headers";
import { getSessionActiveProjectId } from "@/lib/project-context";
import { isCredentialOwnerActive } from "@/lib/security/credential-owner";
import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { eq } from "drizzle-orm";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { rethrowWithSafeCause } from "@/lib/log-safe-error";
import { auth } from "@/utils/auth";
import { db } from "@/utils/db";
import { member } from "@/db/schema";
import { isImpersonatedSession } from "@/lib/rbac/middleware";
import { MCP_READ_SCOPE, isMcpServerEnabled } from "@/lib/mcp/config";
import { mcpAuthApi } from "@/lib/mcp/auth-api";
import { listConnectableProjects } from "@/lib/mcp/connect-project";
import { grantedScopesByProject, verifiedHostForClientId } from "@/lib/mcp/connections";
import { displayClientName } from "@/lib/mcp/client-metadata";
import { AuthCard, AuthHeader } from "@/components/auth/auth-shell";
import { WorkspaceSetup } from "@/components/auth/workspace-setup";
import { McpConsent, type McpConsentProject } from "./mcp-consent";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Connect an app | Supercheck",
  robots: { index: false, follow: false },
  // The signed authorization request is in the URL; never leak it through the Referer header.
  referrer: "no-referrer",
};

function Shell({ title, description, children }: { title: string; description?: string; children?: React.ReactNode }) {
  return (
    <AuthCard>
      <AuthHeader title={title} description={description} />
      {children}
    </AuthCard>
  );
}

function hostOf(value: string | null): string | null {
  if (!value) return null;
  try {
    return new URL(value).host || null;
  } catch {
    return null;
  }
}

export default async function McpConsentPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!isMcpServerEnabled()) {
    return (
      <Shell
        title="Connecting apps is not enabled"
        description="This server does not accept connections from MCP clients."
      />
    );
  }

  // Rebuild the signed query exactly as Better Auth issued it. Verification canonicalises
  // (sorts) the parameters, so key order does not matter, but repeated keys must survive.
  const params = await searchParams;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
      query.append(key, item);
    }
  }
  const oauthQuery = query.toString();

  const { secret } = await auth.$context;
  if (!oauthQuery || !(await verifyOAuthQueryParams(oauthQuery, secret))) {
    return (
      <Shell
        title="This link is no longer valid"
        description="Go back to the app you were connecting and start the connection again."
      />
    );
  }

  const requestHeaders = await headers();
  const session = await auth.api.getSession({ headers: requestHeaders }).catch(rethrowWithSafeCause);
  if (!session?.user || !isCredentialOwnerActive(session.user)) {
    // The sign-in page replays this request against the authorize endpoint once signed in.
    redirect(`/sign-in?${oauthQuery}`);
  }

  if (await isImpersonatedSession()) {
    return (
      <Shell
        title="Connecting apps is unavailable while impersonating"
        description="Stop impersonating, then connect the app from your own account."
      />
    );
  }

  const clientId = query.get("client_id");
  const client = clientId
    ? await mcpAuthApi()
        .getOAuthClientPublic({ headers: requestHeaders, query: { client_id: clientId } })
        .catch(() => null)
    : null;
  if (!clientId || !client) {
    return (
      <Shell
        title="Unknown application"
        description="This application is not registered. Go back to it and start the connection again."
      />
    );
  }

  const requested = (query.get("scope") ?? "").split(/\s+/).filter(Boolean);
  if (!requested.includes(MCP_READ_SCOPE)) {
    return (
      <Shell
        title="Nothing to approve"
        description="This request does not ask for access to your Supercheck data."
      />
    );
  }

  const projects = await listConnectableProjects(session.user.id);
  if (!projects.length) {
    // Someone who signs up from the app never opens the dashboard, which is what creates a new user's workspace.
    const [membership] = await db
      .select({ organizationId: member.organizationId })
      .from(member)
      .where(eq(member.userId, session.user.id))
      .limit(1);
    if (!membership) {
      return (
        <Shell
          title="Set up your workspace"
          description="You need a workspace before an app can connect. This takes a moment."
        >
          <WorkspaceSetup />
        </Shell>
      );
    }
    return (
      <Shell
        title="No project to connect"
        description="You need access to at least one active project before an app can read it."
      />
    );
  }

  const options: McpConsentProject[] = projects.map((project) => ({
    id: project.id,
    name: project.name,
    organizationName: project.organizationName ?? "",
    isDefault: project.isDefault,
  }));

  // Only a project the page lists is sent, never one the user lost access to.
  const activeProjectId = await getSessionActiveProjectId(session.session.token);
  return (
    <McpConsent
      grantedScopesByProject={await grantedScopesByProject(session.user.id, clientId)}
      oauthQuery={oauthQuery}
      userEmail={session.user.email}
      projects={options}
      activeProjectId={options.some((o) => o.id === activeProjectId) ? activeProjectId : null}
      client={{
        name: displayClientName(client.client_name) || "An application",
        verifiedHost: verifiedHostForClientId(clientId),
        // A host such as raw.githubusercontent.com says little on its own; show the whole identifier.
        clientIdUrl: verifiedHostForClientId(clientId) ? clientId : null,
        redirectHost: hostOf(query.get("redirect_uri")) ?? query.get("redirect_uri")?.split(":")[0] ?? null,
      }}
    />
  );
}
