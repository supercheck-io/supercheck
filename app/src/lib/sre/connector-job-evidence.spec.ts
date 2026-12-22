import { normalizePrivateAgentEvidenceSummaries, parsePrivateAgentEvidenceSummaries } from "./connector-job-evidence";

describe("normalizePrivateAgentEvidenceSummaries", () => {
  it("returns bounded sanitized Private Agent evidence summaries", () => {
    const result = normalizePrivateAgentEvidenceSummaries({
      evidence: [
        {
          id: "evidence_1",
          sourceUri: "https://prometheus.example/graph?g0.expr=up",
          title: "Prometheus metric: up",
          summary: "Service was down for 2 minutes",
          evidenceType: "metric",
          observedAt: "2026-06-22T10:00:00.000Z",
          resultHash: "a".repeat(64),
        },
      ],
      truncated: false,
    });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: "evidence_1",
      evidenceType: "metric",
      observedAtDate: new Date("2026-06-22T10:00:00.000Z"),
    });
  });

  it("reads a timestamp with a timezone offset", () => {
    const [item] = normalizePrivateAgentEvidenceSummaries({
      evidence: [{
        id: "e1", sourceUri: "https://github.com/a/b/commit/c", title: "fix", summary: "a/b", evidenceType: "deployment",
        observedAt: "2026-06-22T14:38:36-08:00", resultHash: "a".repeat(64),
      }],
    });
    expect(item.observedAtDate).toEqual(new Date("2026-06-22T22:38:36.000Z"));
  });

  it("drops malformed summaries and unsupported evidence types", () => {
    const result = normalizePrivateAgentEvidenceSummaries({
      evidence: [
        {
          id: "bad_type",
          sourceUri: "https://example.com",
          title: "Unsupported",
          summary: "Nope",
          evidenceType: "secret_dump",
          observedAt: "2026-06-22T10:00:00.000Z",
          resultHash: "b".repeat(64),
        },
        {
          id: "bad_hash",
          sourceUri: "https://example.com",
          title: "Bad hash",
          summary: "Nope",
          evidenceType: "event",
          observedAt: "2026-06-22T10:00:00.000Z",
          resultHash: "not-a-hash",
        },
      ],
    });

    expect(result).toEqual([]);
  });

  it("redacts secrets in title, summary and sourceUri", () => {
    const [item] = normalizePrivateAgentEvidenceSummaries({
      evidence: [
        {
          id: "e1",
          sourceUri: "https://loki.example/query?token=abc123secret&q=up",
          title: "log password=hunter2",
          summary: "Authorization: Bearer abcdef123456 and password=hunter2",
          evidenceType: "log",
          observedAt: "2026-06-22T10:00:00.000Z",
          resultHash: "a".repeat(64),
        },
      ],
    });
    const out = JSON.stringify(item);
    expect(out).not.toMatch(/hunter2|abcdef123456|abc123secret/);
  });

  it("groups repeated log lines from a Private Agent and keeps distinct ones", () => {
    const line = (id: string, text: string, at: string, score: string) => ({
      id,
      sourceUri: `https://es.example/logs/_doc/${id}`,
      title: `Elasticsearch log: ${text}`,
      summary: `logs - checkout - error - score ${score}`,
      evidenceType: "log",
      observedAt: at,
      resultHash: id.padEnd(64, "0"),
    });
    const result = normalizePrivateAgentEvidenceSummaries({
      evidence: [
        line("a1", "upstream timeout after 120ms request_id=1f3a9c0d2b11", "2026-12-03T10:05:00.000Z", "6.03"),
        line("b1", "db pool exhausted", "2026-12-03T10:04:00.000Z", "6.03"),
        line("a2", "upstream timeout after 98ms request_id=77c0aa19be02", "2026-12-03T10:01:00.000Z", "5.90"),
        line("a3", "upstream timeout after 101ms request_id=0b9d11e4c7aa", "2026-12-03T10:03:00.000Z", "6.01"),
      ],
    });
    expect(result.map((item) => item.id)).toEqual(["a1", "b1"]);
    expect(result[0].summary).toBe("×3 · first 10:01:00 · last 10:05:00 UTC · logs - checkout - error - score 6.03");
    expect(result[1].summary).toBe("logs - checkout - error - score 6.03");
  });

  it("notes that other fields may differ when grouped titles were cut by the agent", () => {
    const long = "x".repeat(160);
    const line = (id: string, at: string) => ({
      id,
      sourceUri: `https://loki.example/q?ts=${id}`,
      title: `Loki log: ${long}`,
      summary: "app=checkout - error",
      evidenceType: "log",
      observedAt: at,
      resultHash: id.padEnd(64, "0"),
    });
    const [grouped] = normalizePrivateAgentEvidenceSummaries({
      evidence: [line("a", "2026-12-03T10:05:00.000Z"), line("b", "2026-12-03T10:01:00.000Z")],
    });
    expect(grouped.summary).toBe("×2 · first 10:01:00 · last 10:05:00 UTC · other fields may differ · app=checkout - error");
  });

  it("parses without grouping and skips rows that fail the schema", () => {
    const row = { sourceUri: "https://x.example", title: "t", summary: "s", evidenceType: "log", observedAt: "2026-12-03T10:00:00.000Z" };
    const rows = parsePrivateAgentEvidenceSummaries({
      evidence: [{ ...row, id: "1", resultHash: "a".repeat(64) }, { ...row, id: "2", resultHash: "b".repeat(64) }, { id: "bad" }],
    });
    expect(rows).toHaveLength(2);
  });
});
