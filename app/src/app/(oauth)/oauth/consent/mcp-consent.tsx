"use client";

import { useState } from "react";
import { Eye, Siren, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { useAppConfig } from "@/hooks/use-app-config";
import { AuthCallout, AuthCard, AuthHeader, AuthLegal } from "@/components/auth/auth-shell";
import { MCP_PERMISSIONS, MCP_READ_SCOPE, MCP_SRE_SCOPE } from "@/lib/mcp/config";

export interface McpConsentProject {
  id: string;
  name: string;
  organizationName: string;
  isDefault: boolean;
}

interface Props {
  activeProjectId?: string | null;
  oauthQuery: string;
  userEmail: string;
  projects: McpConsentProject[];
  /** Scopes the signed request offers; only these can be ticked. */
  offeredScopes: string[];
  /** Scopes this app already holds per project; the boxes start from the chosen project's grant. */
  grantedScopesByProject?: Record<string, string[]>;
  client: {
    name: string;
    /** Host that controls this client's metadata document; null when it registered itself. */
    verifiedHost: string | null;
    /** The full metadata-document URL behind verifiedHost. */
    clientIdUrl?: string | null;
    redirectHost: string | null;
  };
  /** Leaves the page for the client's redirect URI. Replaceable so tests need not navigate. */
  navigate?: (url: string) => void;
}

type Phase = "idle" | "submitting" | "redirecting";

const ERROR_COPY: Record<string, string> = {
  forbidden: "You no longer have access to that project. Pick another one.",
  authentication_required: "Your session expired. Reload the page to sign in again.",
  impersonation_not_allowed: "Apps cannot be connected while impersonating a user.",
  invalid_request: "Something is wrong with this request. Go back to the app and try again.",
  consent_failed: "This request expired or was already used. Go back to the app and start again.",
  project_required: "Choose a project first.",
  invalid_scope: "Those permissions cannot be granted for this request. Go back to the app and try again.",
};

const PERMISSION_ICONS: Record<string, typeof Eye> = { [MCP_READ_SCOPE]: Eye, [MCP_SRE_SCOPE]: Sparkles };

export function McpConsent({ oauthQuery, userEmail, projects, activeProjectId = null, offeredScopes, grantedScopesByProject = {}, client, navigate = (url) => window.location.assign(url) }: Props) {
  const { isCloudHosted, isFetched, error: configError } = useAppConfig();
  const legal = isFetched && !configError && isCloudHosted ? <AuthLegal /> : undefined;
  const [projectId, setProjectId] = useState(
    // The project the user is working in, so approving without looking grants the expected one.
    (projects.find((p) => p.id === activeProjectId) ?? projects.find((p) => p.isDefault) ?? projects[0]).id,
  );
  const [initialProjectId] = useState(projectId);
  // Optional scopes start from what this project already granted (nothing for a new connection), never from what the
  // app asked for: a permission is granted only when the user sees it ticked.
  const grantedFor = (id: string) => (grantedScopesByProject[id] ?? []).filter((s) => s !== MCP_READ_SCOPE && offeredScopes.includes(s));
  const [ticked, setTicked] = useState<string[]>(() => grantedFor(projectId));
  const alreadyConnected = projectId in grantedScopesByProject;
  function chooseProject(id: string) {
    setProjectId(id);
    setTicked(grantedFor(id));
  }
  const orderedProjects = [...projects].sort((a, b) => Number(b.id === initialProjectId) - Number(a.id === initialProjectId));
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const busy = phase !== "idle";

  async function decide(accept: boolean) {
    setPhase("submitting");
    setError(null);
    try {
      const response = await fetch("/api/oauth/mcp/consent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accept, oauth_query: oauthQuery, ...(accept ? { projectId, scopes: [MCP_READ_SCOPE, ...ticked] } : {}) }),
      });
      const body = (await response.json().catch(() => ({}))) as { url?: string; error?: string };
      if (!response.ok || !body.url) {
        setError(ERROR_COPY[body.error ?? ""] ?? "Something went wrong. Go back to the app and try again.");
        setPhase("idle");
        return;
      }
      setPhase("redirecting");
      navigate(body.url);
    } catch {
      setError("Network error. Check your connection and try again.");
      setPhase("idle");
    }
  }

  // One org for every project: say it once in the legend instead of on each row.
  const sharedOrg =
    projects[0]?.organizationName && projects.every((p) => p.organizationName === projects[0].organizationName)
      ? projects[0].organizationName
      : null;

  return (
    // The project list is the only region that grows; Approve and Deny stay in view.
    <AuthCard className="max-h-[calc(100dvh-4rem)] gap-4" footer={legal}>
      <AuthHeader
        title={<span className="break-words">Connect {client.name}</span>}
        description={
          client.verifiedHost ? (
            <>
              Metadata hosted at <span className="font-medium text-foreground">{client.verifiedHost}</span>
              {client.clientIdUrl ? (
                <span className="mt-1 block break-all font-mono text-xs">{client.clientIdUrl}</span>
              ) : null}
            </>
          ) : undefined
        }
      />

      {/* Outside the scroll region so it cannot scroll out of sight above Approve. */}
      {client.verifiedHost ? null : (
        <AuthCallout variant="warning">
          <span className="font-medium">Unverified app.</span> It registered itself, so anyone could have chosen this
          name. Only continue if you just started this connection yourself.
        </AuthCallout>
      )}

      <div className="min-h-32 flex-1 space-y-4 overflow-y-auto">
        <fieldset className="min-w-0 space-y-1.5" disabled={busy}>
          <legend className="mb-1 break-words text-sm font-medium">
            Project{sharedOrg ? <span className="font-normal text-muted-foreground"> · {sharedOrg}</span> : null}
          </legend>
          <RadioGroup value={projectId} onValueChange={chooseProject} className="max-h-56 gap-0 divide-y overflow-y-auto rounded-md border">
            {/* The preselected project comes first so it is never scrolled out of view. */}
            {orderedProjects.map((project) => (
              <Label
                key={project.id}
                htmlFor={`project-${project.id}`}
                className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm font-normal hover:bg-muted/40 has-[[data-state=checked]]:bg-primary/10"
              >
                <RadioGroupItem id={`project-${project.id}`} value={project.id} />
                <span className="min-w-0 flex-1 truncate font-medium">{project.name}</span>
                {!sharedOrg && project.organizationName ? (
                  <span className="max-w-[45%] shrink-0 truncate text-xs text-muted-foreground">{project.organizationName}</span>
                ) : null}
              </Label>
            ))}
          </RadioGroup>
        </fieldset>

        <fieldset className="min-w-0 space-y-1.5" disabled={busy}>
          <legend className="mb-1 text-sm font-medium">Permissions</legend>
          <ul className="divide-y rounded-md border">
            {MCP_PERMISSIONS.map((permission) => {
              const id = `permission-${permission.scope.replace(/:/g, "-")}`;
              const locked = permission.scope === MCP_READ_SCOPE;
              const offered = locked || offeredScopes.includes(permission.scope);
              const Icon = PERMISSION_ICONS[permission.scope] ?? Siren;
              return (
                <li key={permission.scope} className="flex gap-2.5 px-3 py-2">
                  <Checkbox
                    id={id}
                    className="mt-0.5 border-muted-foreground/50 disabled:opacity-100"
                    checked={locked || ticked.includes(permission.scope)}
                    disabled={locked || !offered}
                    aria-describedby={`${id}-description`}
                    onCheckedChange={(value) =>
                      setTicked((current) => (value === true ? [...current, permission.scope] : current.filter((s) => s !== permission.scope)))
                    }
                  />
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <Label htmlFor={id} className={locked || !offered ? "flex items-center gap-1.5" : "flex cursor-pointer items-center gap-1.5"}>
                      <Icon className={permission.scope === MCP_SRE_SCOPE ? "size-3.5 text-ai" : "size-3.5 text-muted-foreground"} aria-hidden="true" />
                      {permission.label}
                      {locked ? <span className="text-xs font-normal text-muted-foreground">Always on</span> : null}
                    </Label>
                    <p id={`${id}-description`} className="text-xs text-muted-foreground">
                      {permission.description}
                      {offered ? null : " This app's request does not include it."}
                    </p>
                    <details className="text-xs">
                      <summary className="w-fit cursor-pointer rounded-sm text-muted-foreground underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50">
                        {permission.tools.length} tools
                      </summary>
                      <ul className="mt-1.5 flex flex-wrap gap-1" aria-label={`${permission.label} tools`}>
                        {permission.tools.map((tool) => (
                          <li key={tool} className="rounded-sm bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">{tool}</li>
                        ))}
                      </ul>
                    </details>
                  </div>
                </li>
              );
            })}
          </ul>
          <p className="text-xs text-muted-foreground">
            It cannot run tests or read secrets and variable values. It can only do what your role allows in that
            project.
          </p>
        </fieldset>
      </div>

      <div className="flex flex-col gap-2">
        {alreadyConnected ? (
          <p className="text-center text-xs text-muted-foreground">
            This app is already connected to this project. Approving replaces its permissions with the ones ticked here.
          </p>
        ) : null}

        {client.redirectHost ? (
          <p className="text-center text-xs text-muted-foreground">
            After you approve, you will be sent back to <span className="font-mono">{client.redirectHost}</span>.
          </p>
        ) : null}

        {error ? <AuthCallout variant="error">{error}</AuthCallout> : null}
        <div className="flex w-full gap-2">
          <Button size="lg" variant="outline" className="flex-1" disabled={busy} onClick={() => decide(false)}>
            Deny
          </Button>
          <Button size="lg" className="flex-1" disabled={busy} onClick={() => decide(true)}>
            {phase === "idle" ? "Approve" : phase === "submitting" ? "Connecting…" : "Redirecting…"}
          </Button>
        </div>
        <p className="text-center text-xs text-muted-foreground">
          Signed in as {userEmail}. You can disconnect it any time in{" "}
          <a href="/connected-apps" className="underline underline-offset-2 hover:text-foreground">Connected apps</a>.
        </p>
      </div>
    </AuthCard>
  );
}
