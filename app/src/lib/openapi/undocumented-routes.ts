/**
 * API routes that are left out of the public REST reference (`docs/openapi.json`) on purpose.
 *
 * `route-coverage.spec.ts` fails when a route is in neither place. Document a route that API clients or
 * the CLI may call. Add it here only when it is internal, under the group that says why. Entries are
 * exact paths, not prefixes, so a new route always needs a decision. List `methods` when the other
 * methods of the route are documented.
 */
export type UndocumentedRoutes = {
  reason: string;
  routes: readonly (string | { path: string; methods: readonly string[] })[];
};

export const UNDOCUMENTED_ROUTES: readonly UndocumentedRoutes[] = [
  {
    reason: "Super admin area of the app",
    routes: [
      "/api/admin/check",
      "/api/admin/deletion-jobs",
      "/api/admin/locations",
      "/api/admin/locations/{id}",
      "/api/admin/locations/workers",
      "/api/admin/organizations",
      "/api/admin/organizations/{id}",
      "/api/admin/organizations/{id}/purge",
      "/api/admin/playground-cleanup",
      "/api/admin/queues/{path}",
      "/api/admin/scheduler/init",
      "/api/admin/scheduler/status",
      "/api/admin/stats",
      "/api/admin/stop-impersonation",
      "/api/admin/sync-usage-events",
      "/api/admin/users",
      "/api/admin/users/{id}",
      "/api/admin/users/{id}/organizations",
      "/api/admin/users/{id}/two-factor",
      "/api/admin/users/export",
    ],
  },
  {
    reason: "Sign-in, sign-up and session handling of the app",
    routes: [
      "/api/auth",
      "/api/auth/{all}",
      "/api/auth/chatwoot-token",
      "/api/auth/error",
      "/api/auth/impersonation-status",
      "/api/auth/invalidate-sessions",
      "/api/auth/setup-defaults",
      "/api/auth/sign-in/check",
      "/api/auth/sign-in/email",
      "/api/auth/sign-up/email",
      "/api/auth/user",
      "/api/auth/verify-key",
      "/api/invite/{token}",
    ],
  },
  {
    reason: "Billing of the hosted service",
    routes: [
      "/api/billing/checkout",
      "/api/billing/current",
      "/api/billing/members",
      "/api/billing/notifications",
      "/api/billing/portal",
      "/api/billing/pricing",
      "/api/billing/settings",
      "/api/billing/usage",
      "/api/subscription/reconcile",
      "/api/subscription/status",
    ],
  },
  {
    reason: "Protocol endpoint used by its own client: MCP and OAuth discovery, Private Agent, recorder extension, mail one-click unsubscribe",
    routes: [
      "/.well-known/oauth-authorization-server/api/auth",
      "/.well-known/oauth-protected-resource/api/mcp",
      "/.well-known/openai-apps-challenge",
      "/api/extension/auth",
      "/api/extension/projects",
      "/api/mcp",
      "/api/oauth/mcp/connections",
      "/api/oauth/mcp/connections/{id}",
      "/api/oauth/mcp/consent",
      "/api/private-agents/heartbeat",
      "/api/private-agents/jobs/lease",
      "/api/private-agents/jobs/result",
      "/api/private-agents/registration/exchange",
      "/api/recordings",
      "/api/email/unsubscribe/{token}",
      "/api/status-pages/unsubscribe/{token}",
    ],
  },
  {
    reason: "Deployment probe, runtime settings, assets and telemetry of the app",
    routes: [
      "/api/assets/{path}",
      "/api/client-config/sentry",
      "/api/client-events",
      "/api/config/app",
      "/api/config/auth-providers",
      "/api/config/captcha",
      "/api/config/chatwoot",
      "/api/config/hosting-mode",
      "/api/health/live",
      "/relay/{path}",
    ],
  },
  {
    reason: "Works only from the signed-in app, not with a CLI token",
    routes: [
      "/api/ai/analyze-job",
      "/api/ai/analyze-k6",
      "/api/ai/analyze-monitor",
      "/api/ai/create-test",
      "/api/ai/fix-test",
      "/api/ai/fix-test-stream",
      "/api/me/heard-about",
      "/api/me/preferences",
      "/api/organizations/switch",
      "/api/projects/{id}/setup",
      "/api/projects/{id}/setup/copy",
      "/api/projects/{id}/setup/lock",
      "/api/projects/{id}/setup/scan",
      "/api/projects/{id}/setup/suggest-requirements",
      "/api/projects/switch",
      "/api/sre/chat/actions/{id}",
      "/api/sre/chat/assistant-ui",
      "/api/test",
      "/api/users/{id}/avatar",
      "/api/users/me/avatar",
    ],
  },
  {
    reason: "Feeds one screen of the app; its shape follows that screen",
    routes: [
      "/api/executions/events",
      "/api/executions/running",
      "/api/job-status/events",
      "/api/job-status/events/{runId}",
      "/api/monitors/down-count",
      "/api/queue-stats/sse",
      "/api/sre/diagnostic-recipes",
      "/api/sre/onboarding",
      "/api/sre/private-agents",
    ],
  },
  {
    reason: "No client or documentation uses it",
    routes: ["/api/cli/project-config", "/api/cli/project-config/deploy"],
  },
  {
    reason: "Always refuses: organizations are created at sign-up",
    routes: [{ path: "/api/organizations", methods: ["POST"] }],
  },
];
