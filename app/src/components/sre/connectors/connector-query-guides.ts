import { observabilityQueryGuides } from "./observability-query-guides";
import { getDiagnosticQueryAdapterRecipes } from "@/lib/sre/connectors/diagnostic-query-adapters";

export type ConnectorQueryGuide = {
  label: string;
  queryLabel: string;
  queryPlaceholder: string;
  endpointPlaceholder: string;
  setupHint: string;
  credentialHint: string;
  examples: Array<{
    label: string;
    query: string;
    description: string;
  }>;
  docs?: Array<{
    label: string;
    href: string;
  }>;
};

const defaultGuide: ConnectorQueryGuide = {
  label: "Generic integration",
  queryLabel: "Query",
  queryPlaceholder: "Search for recent operational evidence",
  endpointPlaceholder: "https://api.example.com",
  setupHint:
    "Use a read-only endpoint reachable from the selected execution mode.",
  credentialHint: "Use read-only credentials. Leave empty to configure later.",
  examples: [
    {
      label: "Recent errors",
      query: "error",
      description:
        "Find recent error-shaped evidence for the selected service.",
    },
  ],
};

const guides: Record<string, ConnectorQueryGuide> = {
  github: {
    label: "GitHub",
    queryLabel: "Commit search",
    queryPlaceholder: "repo:acme/checkout deploy OR rollback",
    endpointPlaceholder: "https://api.github.com",
    setupHint:
      "Use the GitHub API endpoint. For GitHub Enterprise, use the enterprise API base URL.",
    credentialHint:
      "Use a read-only token with repository metadata access only.",
    examples: [
      {
        label: "Recent deploys",
        query: "repo:acme/checkout deploy",
        description:
          "Find deployment-related commits for a service repository.",
      },
      {
        label: "Rollback commits",
        query: "repo:acme/checkout rollback",
        description: "Find rollback commits that may explain a recovery.",
      },
    ],
    docs: [
      {
        label: "GitHub commit search",
        href: "https://docs.github.com/en/search-github/searching-on-github/searching-commits",
      },
    ],
  },
  gitlab: {
    label: "GitLab",
    queryLabel: "Project commit search",
    queryPlaceholder: "project:acme/checkout deploy",
    endpointPlaceholder: "https://gitlab.com/api/v4",
    setupHint:
      "Use the GitLab REST API v4 endpoint. Self-managed instances must include /api/v4 in the endpoint URL.",
    credentialHint:
      "Use a read-only personal, project, or group access token with access only to the required repositories.",
    examples: [
      {
        label: "Recent deploys",
        query: "project:acme/checkout deploy",
        description: "Find deployment-related commits in one GitLab project.",
      },
      {
        label: "Rollback commits",
        query: "project:acme/checkout rollback",
        description:
          "Find rollback changes that may explain mitigation or recovery.",
      },
    ],
    docs: [
      {
        label: "GitLab API authentication",
        href: "https://docs.gitlab.com/api/rest/authentication/",
      },
      {
        label: "GitLab commits API",
        href: "https://docs.gitlab.com/api/commits/",
      },
    ],
  },
  kubernetes: {
    label: "Kubernetes",
    queryLabel: "Label selector",
    queryPlaceholder: "app=checkout",
    endpointPlaceholder: "https://kubernetes.default.svc",
    setupHint:
      "Use a Kubernetes API endpoint reachable from the app or Private Agent network.",
    credentialHint:
      "Use a service account token limited to read pods/events in the required namespaces.",
    examples: [
      {
        label: "Service pods",
        query: "app=checkout",
        description:
          "Inspect pod phase, readiness, and restart counts for one service.",
      },
      {
        label: "Canary pods",
        query: "app=checkout,track=canary",
        description:
          "Focus investigation on a canary or progressive rollout slice.",
      },
    ],
    docs: [
      {
        label: "Kubernetes label selectors",
        href: "https://kubernetes.io/docs/concepts/overview/working-with-objects/labels/",
      },
    ],
  },
  prometheus: {
    label: "Prometheus",
    queryLabel: "PromQL",
    queryPlaceholder:
      'sum(rate(http_requests_total{service="checkout",status=~"5.."}[5m]))',
    endpointPlaceholder: "https://prometheus.example.com",
    setupHint:
      "Use the Prometheus API base URL and keep query windows bounded to the incident timeframe.",
    credentialHint:
      "Use a read-only bearer token or proxy credential if your Prometheus endpoint requires auth.",
    examples: [
      {
        label: "5xx rate",
        query:
          'sum(rate(http_requests_total{service="checkout",status=~"5.."}[5m]))',
        description: "Measure service error rate during the incident window.",
      },
      {
        label: "Latency p95",
        query:
          'histogram_quantile(0.95, sum(rate(http_request_duration_seconds_bucket{service="checkout"}[5m])) by (le))',
        description:
          "Check whether latency moved before or during the incident.",
      },
    ],
    docs: [
      {
        label: "Prometheus HTTP API",
        href: "https://prometheus.io/docs/prometheus/latest/querying/api/",
      },
    ],
  },
  grafana: {
    label: "Grafana",
    queryLabel: "Dashboard search",
    queryPlaceholder: "checkout latency",
    endpointPlaceholder: "https://grafana.example.com",
    setupHint:
      "Use the Grafana API base URL. Dashboard search returns context links, not raw panel data.",
    credentialHint:
      "Use a read-only service account token with dashboard search permissions.",
    examples: [
      {
        label: "Service dashboards",
        query: "checkout",
        description: "Find dashboards related to the affected service.",
      },
      {
        label: "Latency views",
        query: "checkout latency",
        description: "Find dashboards that may contain useful latency panels.",
      },
    ],
    docs: [
      {
        label: "Grafana search API",
        href: "https://grafana.com/docs/grafana/latest/developers/http_api/folder_dashboard_search/",
      },
    ],
  },
  sentry: {
    label: "Sentry",
    queryLabel: "Issue query",
    queryPlaceholder: "is:unresolved level:error",
    endpointPlaceholder:
      "https://sentry.example.com/api/0/projects/acme/checkout",
    setupHint:
      "Use a Sentry project API endpoint. Keep the integration scoped to the service that owns the project.",
    credentialHint:
      "Use a read-only token that can list project issues but cannot mutate issue state.",
    examples: [
      {
        label: "Unresolved errors",
        query: "is:unresolved level:error",
        description: "Find active error issues during the incident window.",
      },
      {
        label: "Regression candidates",
        query: "is:unresolved firstSeen:-24h",
        description: "Focus on issues that first appeared recently.",
      },
    ],
    docs: [
      {
        label: "Sentry search syntax",
        href: "https://docs.sentry.io/product/sentry-basics/search/",
      },
    ],
  },
  datadog: {
    label: "Datadog",
    queryLabel: "Event tags",
    queryPlaceholder: "service:checkout env:prod",
    endpointPlaceholder: "https://api.datadoghq.com",
    setupHint:
      "Use the Datadog API site for the account region, such as api.datadoghq.eu for EU accounts.",
    credentialHint:
      "Enter both a Datadog API key and an application key with read-only event access for the account region.",
    examples: [
      {
        label: "Service events",
        query: "service:checkout env:prod",
        description:
          "Find monitor, deploy, and operational events for the affected service.",
      },
      {
        label: "Monitor alerts",
        query: "source:alert service:checkout",
        description: "Find Datadog alert events related to the incident.",
      },
    ],
    docs: [
      {
        label: "Datadog events API",
        href: "https://docs.datadoghq.com/api/latest/events/",
      },
    ],
  },
  loki: {
    label: "Loki",
    queryLabel: "LogQL",
    queryPlaceholder: '{service="checkout"} |= "error"',
    endpointPlaceholder: "https://loki.example.com",
    setupHint:
      "Use the Loki API base URL. Prefer label selectors that narrow to one service before text filters.",
    credentialHint:
      "Use a read-only token or gateway credential for query-range access.",
    examples: [
      {
        label: "Service errors",
        query: '{service="checkout"} |= "error"',
        description: "Find error log lines for the affected service.",
      },
      {
        label: "Timeouts",
        query: '{service="checkout"} |~ "timeout|deadline|upstream"',
        description: "Search for timeout patterns across logs.",
      },
    ],
    docs: [
      {
        label: "Loki HTTP API",
        href: "https://grafana.com/docs/loki/latest/reference/loki-http-api/",
      },
    ],
  },
  elasticsearch: {
    label: "Elasticsearch/OpenSearch",
    queryLabel: "Query string",
    queryPlaceholder: "service.name:checkout AND (error OR exception)",
    endpointPlaceholder: "https://elasticsearch.example.com",
    setupHint:
      "Use an Elasticsearch-compatible API endpoint. Index and timestamp field filters can be set in diagnostic query definitions.",
    credentialHint:
      "Use a read-only credential limited to search APIs and approved log indices.",
    examples: [
      {
        label: "Service errors",
        query: "service.name:checkout AND (error OR exception)",
        description: "Find error documents for the affected service.",
      },
      {
        label: "HTTP 5xx",
        query:
          "service.name:checkout AND http.response.status_code:[500 TO 599]",
        description: "Find server-side HTTP failures in ECS-style logs.",
      },
    ],
    docs: [
      {
        label: "Elasticsearch query string",
        href: "https://www.elastic.co/docs/reference/query-languages/query-dsl/query-dsl-query-string-query",
      },
    ],
  },
  mcp: {
    label: "MCP server",
    queryLabel: "Tool",
    queryPlaceholder: "Tools are called by investigations, not searched",
    endpointPlaceholder: "https://mcp.internal.example.com/mcp",
    setupHint:
      "Streamable HTTP endpoint of an MCP server in your network. Reached only through a Private Agent. After saving, use Manage MCP tools to discover and allowlist read-only tools.",
    credentialHint:
      "Optional bearer token, or a custom header name plus value. Leave empty for servers that do not require authentication.",
    examples: [],
  },
  tempo: {
    label: "Grafana Tempo",
    queryLabel: "Trace search",
    queryPlaceholder: "service:checkout minDuration:1s",
    endpointPlaceholder: "https://tempo.example.com",
    setupHint:
      "Use the Tempo API base URL. Service/tag syntax is converted to Tempo search tags; TraceQL can be passed through directly.",
    credentialHint:
      "Use a read-only token or gateway credential for trace search APIs.",
    examples: [
      {
        label: "Slow traces",
        query: "service:checkout minDuration:1s",
        description: "Find slow traces for the affected service.",
      },
      {
        label: "TraceQL errors",
        query: '{ resource.service.name = "checkout" && status = error }',
        description: "Use TraceQL directly for error-shaped traces.",
      },
    ],
    docs: [
      {
        label: "Tempo API",
        href: "https://grafana.com/docs/tempo/latest/api_docs/",
      },
    ],
  },
  aws_cloudwatch: {
    label: "AWS CloudWatch",
    queryLabel: "Alarm or metric query",
    queryPlaceholder: "prefix:checkout state:ALARM",
    endpointPlaceholder: "https://monitoring.us-east-1.amazonaws.com",
    setupHint:
      "Use the regional CloudWatch endpoint for the workload account. Keep IAM permissions read-only and service scoped where possible.",
    credentialHint:
      "Use an access key with CloudWatch read-only permissions. Prefer short-lived STS credentials when possible.",
    examples: [
      {
        label: "Active alarms",
        query: "prefix:checkout state:ALARM",
        description: "Find active CloudWatch alarms matching a service prefix.",
      },
      {
        label: "Target latency",
        query:
          "namespace:AWS/ApplicationELB metric:TargetResponseTime dimension:LoadBalancer=app/checkout stat:Average period:60",
        description:
          "Fetch bounded metric data for a specific CloudWatch metric.",
      },
    ],
    docs: [
      {
        label: "CloudWatch API",
        href: "https://docs.aws.amazon.com/AmazonCloudWatch/latest/APIReference/Welcome.html",
      },
      {
        label: "AWS IAM best practices",
        href: "https://docs.aws.amazon.com/IAM/latest/UserGuide/best-practices.html",
      },
    ],
  },
  pagerduty: {
    label: "PagerDuty",
    queryLabel: "Incident filter",
    queryPlaceholder: "service:checkout status:triggered",
    endpointPlaceholder: "https://api.pagerduty.com",
    setupHint:
      "Use the PagerDuty REST API endpoint. Searches are bounded to the selected incident time window before local text filtering.",
    credentialHint:
      "Use a read-only REST API key with incidents.read access. Do not use an Events API integration key.",
    examples: [
      {
        label: "Triggered incidents",
        query: "status:triggered service:checkout",
        description:
          "Find triggered incidents for the affected service in the selected time window.",
      },
      {
        label: "High urgency",
        query: "urgency:high checkout",
        description:
          "Find high-urgency PagerDuty incidents related to the service.",
      },
    ],
    docs: [
      {
        label: "PagerDuty REST API",
        href: "https://developer.pagerduty.com/api-reference/",
      },
    ],
  },
  jira: {
    label: "Jira",
    queryLabel: "JQL",
    queryPlaceholder:
      'project = CHECKOUT AND labels = "checkout" AND updated >= -14d',
    endpointPlaceholder: "https://your-domain.atlassian.net",
    setupHint:
      "Use your Jira site URL (Cloud) or base URL (Data Center). Plain text is searched with a time window; JQL is passed through as-is. Scope to operational tickets, incidents, deploys, and changes.",
    credentialHint:
      "Cloud: account email plus an API token for a dedicated read-only user with Browse Projects permission. Data Center: leave the email empty and use a personal access token. Avoid administrator tokens.",
    examples: [
      {
        label: "Recent service tickets",
        query: 'project = CHECKOUT AND labels = "checkout" AND updated >= -14d',
        description:
          "Find recent operational tickets for the selected service.",
      },
      {
        label: "Open incidents",
        query:
          'labels = "checkout" AND status in ("Incident", "In Progress") AND updated >= -7d',
        description:
          "Focus investigation on active or recently updated incident/change work.",
      },
    ],
    docs: [
      {
        label: "Jira advanced search",
        href: "https://support.atlassian.com/jira-software-cloud/docs/what-is-advanced-search-in-jira-cloud/",
      },
      {
        label: "Jira issue search API",
        href: "https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/",
      },
    ],
  },
  confluence: {
    label: "Confluence",
    queryLabel: "CQL",
    queryPlaceholder: 'space = "SRE" AND type = "page" AND text ~ "checkout"',
    endpointPlaceholder: "https://your-domain.atlassian.net/wiki",
    setupHint:
      "Use your Confluence site URL (Cloud, /wiki is added automatically) or base URL (Data Center). Plain text searches pages and blog posts; CQL is passed through as-is. Page bodies are fetched for the top hits only.",
    credentialHint:
      "Cloud: account email plus an API token for a dedicated user with view-only access to the needed spaces. Data Center: leave the email empty and use a personal access token.",
    examples: [
      {
        label: "Service runbooks",
        query: 'space = "SRE" AND type = "page" AND text ~ "checkout runbook"',
        description:
          "Find service-specific runbooks before generating investigation recommendations.",
      },
      {
        label: "Recent postmortems",
        query:
          'type = "page" AND text ~ "checkout postmortem" AND lastmodified >= now("-180d")',
        description:
          "Find recent incident writeups for repeat-failure context.",
      },
    ],
    docs: [
      {
        label: "Confluence CQL",
        href: "https://developer.atlassian.com/cloud/confluence/advanced-searching-using-cql/",
      },
      {
        label: "Confluence REST API",
        href: "https://developer.atlassian.com/cloud/confluence/rest/v2/",
      },
    ],
  },
  notion: {
    label: "Notion",
    queryLabel: "Search query",
    queryPlaceholder: "checkout incident runbook",
    endpointPlaceholder: "https://api.notion.com",
    setupHint:
      "Notion is reached at api.notion.com (the endpoint field is ignored). Share only approved runbook pages with the integration; page text is fetched for the top hits only.",
    credentialHint:
      "Use an internal integration token with read-only access to the required pages or databases.",
    examples: [
      {
        label: "Service runbook",
        query: "checkout incident runbook",
        description:
          "Find the primary runbook or operational procedure for a service.",
      },
      {
        label: "Postmortem notes",
        query: "checkout postmortem incident retrospective",
        description:
          "Find prior incident notes that may explain repeat failures.",
      },
    ],
    docs: [
      {
        label: "Notion search API",
        href: "https://developers.notion.com/reference/post-search",
      },
    ],
  },
};

export function getConnectorQueryGuide(type: string): ConnectorQueryGuide {
  return guides[type] ?? observabilityQueryGuides[type] ?? defaultGuide;
}

/**
 * A query that runs as-is for the service: the connector's `$service` recipe with the
 * service's OTel name, or the guide's first example when no recipe fits.
 */
export function getServiceQuery(type: string, serviceName?: string): string {
  const fallback = getConnectorQueryGuide(type).examples[0]?.query ?? "";
  const name = serviceName?.trim();
  // Never inject a name that is not a plain identifier (same bound as the recipe schemas).
  if (!name || !/^[A-Za-z0-9._:-]{1,100}$/.test(name)) return fallback;
  // Elasticsearch recipes leave the name unquoted, so a colon would break the query.
  if (type === "elasticsearch" && name.includes(":")) return fallback;

  for (const recipe of getDiagnosticQueryAdapterRecipes(type)) {
    if (!recipe.template.includes("$service")) continue;
    const schema = recipe.parameterSchema as Record<string, { default?: unknown }>;
    let usable = true;
    const query = recipe.template.replace(/\$([a-z_]+)/g, (_, key: string) => {
      if (key === "service") return name;
      const value = schema[key]?.default;
      if (value === undefined) usable = false;
      return String(value);
    });
    if (usable) return query;
  }
  return fallback;
}
