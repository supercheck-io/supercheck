import {
  boundedStageWindowMinutes,
  parseStagedEvidenceToolName,
  validateStagedEvidenceQuery,
  validateStagedEvidenceTransition,
} from "./staged-evidence";
import { ConnectorQueryRejectedError } from "./providers/provider-query-guards";

describe("staged connector evidence", () => {
  it("requires the immediately preceding stage", () => {
    expect(() => validateStagedEvidenceTransition({
      stage: "sample",
      completedStages: new Set(),
    })).toThrow("Complete the statistics evidence stage");
    // Retryable: the agent runs the earlier stage instead of losing the connector.
    expect(() => validateStagedEvidenceTransition({
      stage: "sample",
      completedStages: new Set(),
    })).toThrow(ConnectorQueryRejectedError);

    expect(() => validateStagedEvidenceTransition({
      stage: "sample",
      completedStages: new Set(["statistics"]),
    })).not.toThrow();
  });

  it("allows statistics to start a staged investigation", () => {
    expect(() => validateStagedEvidenceTransition({
      stage: "statistics",
      completedStages: new Set(),
    })).not.toThrow();
  });

  it("bounds early windows and parses only known stage audit names", () => {
    expect(boundedStageWindowMinutes("statistics", 60)).toBe(15);
    expect(boundedStageWindowMinutes("correlation", 60)).toBe(60);
    expect(parseStagedEvidenceToolName("agent.connector.search.stage.signatures")).toBe("signatures");
    expect(parseStagedEvidenceToolName("agent.connector.search.stage.unknown")).toBeNull();
  });

  it("requires a real LogQL metric operation for the statistics stage", () => {
    expect(() => validateStagedEvidenceQuery({
      connectorType: "loki",
      stage: "statistics",
      query: '{service="checkout"}',
    })).toThrow("LogQL metric function");
    expect(() => validateStagedEvidenceQuery({
      connectorType: "loki",
      stage: "statistics",
      query: 'sum(count_over_time({service="checkout"}[5m]))',
    })).not.toThrow();
  });
});

describe("normalizeStagedEvidenceQuery", () => {
  const { normalizeStagedEvidenceQuery } = jest.requireActual("./staged-evidence") as typeof import("./staged-evidence");
  it("turns a plain Loki selector sent as statistics into its count", () => {
    const query = normalizeStagedEvidenceQuery({ connectorType: "loki", stage: "statistics", query: '{service_name="tracking"} |= "error"' });
    expect(query).toBe('sum(count_over_time({service_name="tracking"} |= "error" [5m]))');
    expect(() => validateStagedEvidenceQuery({ connectorType: "loki", stage: "statistics", query })).not.toThrow();
  });
  it("leaves metric queries, other stages and other connectors alone", () => {
    const metric = "sum(rate({app=\"x\"}[5m]))";
    expect(normalizeStagedEvidenceQuery({ connectorType: "loki", stage: "statistics", query: metric })).toBe(metric);
    expect(normalizeStagedEvidenceQuery({ connectorType: "loki", stage: "sample", query: '{app="x"}' })).toBe('{app="x"}');
    expect(normalizeStagedEvidenceQuery({ connectorType: "elasticsearch", stage: "statistics", query: "{x}" })).toBe("{x}");
    for (const query of ['{app="x"} | unwrap latency', '{app="x"} # note']) {
      expect(normalizeStagedEvidenceQuery({ connectorType: "loki", stage: "statistics", query })).toBe(query);
    }
  });
});
