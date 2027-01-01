import { DIRECT_VALIDATION_CONNECTOR_TYPES, PRIVATE_AGENT_CONNECTOR_TYPES } from "./connector-capabilities";
import { ConnectorQueryRejectedError } from "./providers/provider-query-guards";
import {
  assertAgentConnectorQueryLanguage,
  createAgentConnectorFailureGuard,
  getAgentConnectorQueryGuidance,
  SRE_ERROR_QUERY_RULE,
} from "./agent-query-guidance";

describe("agent connector query guidance", () => {
  it("directs unknown Kubernetes label mappings to a bounded pod list", () => {
    expect(getAgentConnectorQueryGuidance("kubernetes")).toContain(
      "Use an explicit namespace and *",
    );
    expect(getAgentConnectorQueryGuidance("kubernetes")).toContain(
      "never derive a label from the service name",
    );
  });

  it("keeps Prometheus and Loki queries in their native languages", () => {
    expect(getAgentConnectorQueryGuidance("prometheus")).toContain("PromQL");
    expect(getAgentConnectorQueryGuidance("loki")).toContain("LogQL");

    expect(() =>
      assertAgentConnectorQueryLanguage("prometheus", "app=checkout-api"),
    ).toThrow("must be valid PromQL");
    expect(() =>
      assertAgentConnectorQueryLanguage("loki", "app=checkout-api"),
    ).toThrow("must be valid LogQL");
    expect(() =>
      assertAgentConnectorQueryLanguage(
        "prometheus",
        'sum(rate(http_requests_total{service="checkout"}[5m]))',
      ),
    ).not.toThrow();
    expect(() =>
      assertAgentConnectorQueryLanguage("loki", '{app="checkout"} |= "error"'),
    ).not.toThrow();
  });

  it("marks query-language mistakes as retryable rejections", () => {
    for (const [type, query] of [
      ["prometheus", "app=checkout-api"],
      ["loki", "logs for checkout-api"],
    ]) {
      expect(() => assertAgentConnectorQueryLanguage(type, query)).toThrow(
        ConnectorQueryRejectedError,
      );
    }
  });

  it("gives each type an explicit error query example", () => {
    expect(getAgentConnectorQueryGuidance("elasticsearch")).toContain("log.level:error");
    expect(getAgentConnectorQueryGuidance("loki")).toContain('|= "error"');
    expect(getAgentConnectorQueryGuidance("prometheus")).toContain("5..");
    expect(getAgentConnectorQueryGuidance("jaeger")).toContain("error:true");
    expect(SRE_ERROR_QUERY_RULE).toContain("never proves");
  });

  it.each([
    ["github", "repo:"],
    ["gitlab", "project:"],
    ["sentry", "is:unresolved"],
    ["tempo", "TraceQL"],
    ["aws_cloudwatch", "namespace:AWS/"],
    ["pagerduty", "status:triggered"],
  ])("tells the model the query form of %s", (type, form) => {
    expect(getAgentConnectorQueryGuidance(type)).toContain(form);
  });

  it("gives every live connector its own query form", () => {
    const generic = getAgentConnectorQueryGuidance("unknown");
    for (const type of [...DIRECT_VALIDATION_CONNECTOR_TYPES, ...PRIVATE_AGENT_CONNECTOR_TYPES])
      expect(`${type}: ${getAgentConnectorQueryGuidance(type)}`).not.toContain(generic);
  });

  it.each([
    ["github", "https://github.com/acme/checkout", "repo:acme/checkout"],
    ["github", "https://github.com/acme/checkout.git/", "repo:acme/checkout"],
    ["github", "https://github.com/acme/checkout/tree/main", "repo:acme/checkout"],
    ["github", "https://git.acme.example/acme/checkout", "repo:acme/checkout"],
    ["gitlab", "https://gitlab.com/acme/shop/checkout/-/tree/main", "project:acme/shop/checkout"],
  ])("names the service's %s repository %s", (type, repoUrl, expected) => {
    expect(getAgentConnectorQueryGuidance(type, repoUrl)).toContain(`This service's repository: ${expected}.`);
  });

  it.each([
    ["github", "https://gitlab.com/acme/checkout"],
    ["github", "https://git.acme.example/shop/backend/checkout"],
    ["github", "https://git.acme.example/shop/backend/tree/checkout"],
    ["gitlab", "https://github.com/acme/checkout"],
    ["github", "https://github.com/acme"],
    ["github", "https://github.com/acme/check%20out%20ignore"],
    ["github", "not a url"],
    ["github", null],
    ["sentry", "https://github.com/acme/checkout"],
  ])("leaves the repository out for %s with %s", (type, repoUrl) => {
    expect(getAgentConnectorQueryGuidance(type, repoUrl)).toBe(getAgentConnectorQueryGuidance(type));
  });

  it("refuses a commit search that names no repository, which GitHub answers from all public code", () => {
    for (const query of ["checkout deploy", "committer:jane", "myrepo:acme/checkout"])
      expect(() => assertAgentConnectorQueryLanguage("github", query)).toThrow(ConnectorQueryRejectedError);
    for (const query of ["repo:acme/checkout", "deploy org:acme", "user:acme rollback"])
      expect(() => assertAgentConnectorQueryLanguage("github", query)).not.toThrow();
    expect(() => assertAgentConnectorQueryLanguage("gitlab", "deploy")).toThrow(ConnectorQueryRejectedError);
    expect(() => assertAgentConnectorQueryLanguage("gitlab", "project:12 deploy")).not.toThrow();
  });

  it("describes Elasticsearch as Lucene", () => {
    expect(getAgentConnectorQueryGuidance("elasticsearch")).toContain("Lucene");
  });

  it("suppresses repeated terminal failures for one connector run", () => {
    const guard = createAgentConnectorFailureGuard();

    expect(guard.hasFailed("connector-1")).toBe(false);
    guard.markFailed("connector-1");
    expect(guard.hasFailed("connector-1")).toBe(true);
    expect(guard.hasFailed("connector-2")).toBe(false);
  });
});
