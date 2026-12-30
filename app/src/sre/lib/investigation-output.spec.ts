import {
  isUnreadableReport,
  stripEvidenceIdLists,
  confidenceNotificationDetail,
  findingEmailDetail,
  formatInvestigationMarkdown,
  parseInvestigationOutput,
  readStoredHypotheses,
} from "./investigation-output";

const E1 = "018f0000-0000-7000-8000-000000000001";
const E2 = "018f0000-0000-7000-8000-000000000002";
const UNKNOWN = "018f0000-0000-7000-8000-0000000000ff";
const known = new Set([E1, E2]);

const base = {
  outcome: "identified",
  confidence: 0.8,
  conclusion: "Checkout latency began after deploy 42.",
  hypotheses: [
    { title: "Deploy 42 regression", state: "validated", rationale: "Latency step at deploy time", evidenceIds: [E1, UNKNOWN] },
    { title: "Database saturation", state: "ruled_out", rationale: "CPU flat", evidenceIds: [E2] },
  ],
  nextChecks: ["Compare p95 before and after deploy 42"],
};

describe("parseInvestigationOutput", () => {
  it("parses a plain JSON answer and drops unknown citations", () => {
    const result = parseInvestigationOutput(JSON.stringify(base), known);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output.outcome).toBe("identified");
    expect(result.output.confidence).toBe(0.8);
    expect(result.output.hypotheses[0]).toMatchObject({ key: "h1", state: "validated", evidenceIds: [E1] });
    expect(result.output.hypotheses[1].key).toBe("h2");
    expect(result.output.topEvidenceIds).toEqual([E1]);
  });

  it("accepts a fenced JSON block surrounded by prose", () => {
    const result = parseInvestigationOutput(`Here you go:\n\`\`\`json\n${JSON.stringify(base)}\n\`\`\``, known);
    expect(result.ok).toBe(true);
  });

  it("degrades (ok=false) on prose, schema violations and out-of-range confidence", () => {
    expect(parseInvestigationOutput("The root cause is probably the database.", known).ok).toBe(false);
    expect(parseInvestigationOutput(JSON.stringify({ ...base, confidence: 4 }), known).ok).toBe(false);
    expect(parseInvestigationOutput(JSON.stringify({ ...base, conclusion: "" }), known).ok).toBe(false);
    expect(parseInvestigationOutput(JSON.stringify({ ...base, outcome: "maybe" }), known).ok).toBe(false);
  });

  it("trims small model slips instead of discarding the result", () => {
    const sloppy = {
      ...base,
      conclusion: "c".repeat(2000),
      nextChecks: ["a", "b", "c", "d", "e", "f", 7],
      hypotheses: [
        { title: "t".repeat(300), state: "validated", evidenceIds: [E1, "evidence abcd1234", 12], rationale: "r".repeat(900) },
        { title: "bad state", state: "maybe" },
        ...Array.from({ length: 6 }, (_, i) => ({ title: `h${i}`, state: "inconclusive" })),
      ],
    };
    const result = parseInvestigationOutput(JSON.stringify(sloppy), known);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output.conclusion).toHaveLength(1500);
    expect(result.output.nextChecks).toHaveLength(5);
    expect(result.output.hypotheses).toHaveLength(5);
    expect(result.output.hypotheses[0].title).toHaveLength(160);
    expect(result.output.hypotheses[0].rationale).toHaveLength(500);
    expect(result.output.hypotheses[0].evidenceIds).toEqual([E1]);
    expect(result.output.hypotheses.map((h) => h.title)).not.toContain("bad state");
  });

  it("never reports an identified cause without a validated, cited hypothesis", () => {
    const uncited = { ...base, hypotheses: [{ title: "Deploy 42", state: "validated", evidenceIds: [UNKNOWN] }] };
    const result = parseInvestigationOutput(JSON.stringify(uncited), known);
    expect(result.ok && result.output).toMatchObject({
      outcome: "inconclusive",
      confidence: 0,
      downgraded: true,
      topEvidenceIds: [],
    });
    if (result.ok) expect(result.output.hypotheses[0].state).toBe("inconclusive");
  });

  it("downgrades low-confidence claims and keeps explicit inconclusive outcomes at zero", () => {
    const low = parseInvestigationOutput(JSON.stringify({ ...base, confidence: 0.1 }), known);
    expect(low.ok && low.output.outcome).toBe("inconclusive");
    const explicit = parseInvestigationOutput(
      JSON.stringify({ ...base, outcome: "inconclusive", confidence: 0.6, hypotheses: [] }),
      known,
    );
    expect(explicit.ok && explicit.output).toMatchObject({ outcome: "inconclusive", confidence: 0, downgraded: false });
  });

  it("caps top citations at three distinct ids", () => {
    const ids = Array.from({ length: 5 }, (_, i) => `018f0000-0000-7000-8000-00000000010${i}`);
    const out = parseInvestigationOutput(
      JSON.stringify({ ...base, hypotheses: [{ title: "x", state: "validated", evidenceIds: ids }] }),
      new Set(ids),
    );
    expect(out.ok && out.output.topEvidenceIds).toHaveLength(3);
  });
});

describe("formatInvestigationMarkdown / readStoredHypotheses", () => {
  it("renders conclusion, hypotheses and next checks", () => {
    const result = parseInvestigationOutput(JSON.stringify(base), known);
    if (!result.ok) throw new Error("expected ok");
    const md = formatInvestigationMarkdown(result.output);
    expect(md).toContain("Checkout latency began");
    expect(md).toContain("Validated: Deploy 42 regression");
    expect(md).toContain("Ruled out: Database saturation");
    expect(md).toContain("Compare p95");
  });

  it("drops malformed stored entries", () => {
    expect(readStoredHypotheses(null)).toEqual([]);
    expect(readStoredHypotheses([{ key: "h1", title: "t", state: "validated" }, { nope: 1 }])).toHaveLength(1);
  });
});

describe("evidence id lists in text", () => {
  it("strips inline id lists and still lists reviewed evidence for inconclusive runs", () => {
    const text = JSON.stringify({
      ...base,
      outcome: "inconclusive",
      confidence: 0,
      conclusion: `Both regions returned 503 [${E1}; ${E1}]. Cause undetermined.`,
      hypotheses: [{ title: "Gateway", state: "inconclusive", rationale: `503 seen (${E1})`, evidenceIds: [E1] }],
    });
    const result = parseInvestigationOutput(text, known);
    expect(result.ok && result.output.conclusion).toBe("Both regions returned 503. Cause undetermined.");
    expect(result.ok && result.output.hypotheses[0].rationale).toBe("503 seen");
    expect(result.ok && result.output.topEvidenceIds).toEqual([E1]);
  });

  it("strips placeholder evidence and log references the model leaves without a target", () => {
    expect(stripEvidenceIdLists("Job marked failed (Evidence ID:(#)).")).toBe("Job marked failed.");
    expect(stripEvidenceIdLists(`Run failed after 16s ([Log ID: ${E1}](#)).`)).toBe("Run failed after 16s.");
    expect(stripEvidenceIdLists(`ok (see [Log ID: ${E1}](#)) end`)).toBe("ok (see) end");
    expect(stripEvidenceIdLists("See [the runbook](https://example.com/runbook).")).toBe("See [the runbook](https://example.com/runbook).");
  });

  it("strips ids separated by spaces, commas or semicolons, and stays fast on a list that is never closed", () => {
    expect(stripEvidenceIdLists(`Seen ( ${E1} ${E1}, ${E1} ;${E1}; ).`)).toBe("Seen.");
    const open = `Seen [${Array(27).fill(E1).join(" ")} and more`;
    const start = performance.now();
    expect(stripEvidenceIdLists(open)).toBe(open);
    expect(stripEvidenceIdLists(`a${" ".repeat(50_000)}b`)).toBe("a b");
    for (const text of ["([log id", "(evidence id"].map((label) => `${label}${" ".repeat(50_000)}x`)) {
      expect(stripEvidenceIdLists(text)).toBe(`${text.slice(0, text.indexOf(" id"))} id x`);
    }
    expect(parseInvestigationOutput(`\`\`\`${" ".repeat(150_000)}x`, known).ok).toBe(false);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});

describe("finding notifications", () => {
  const parsed = parseInvestigationOutput(JSON.stringify({ ...base, conclusion: `Checkout latency began after deploy 42 (${E1}).` }), known);
  const output = parsed.ok ? parsed.output : null;

  it("chat gets the confidence label only; email adds the finding without evidence ids", () => {
    expect(confidenceNotificationDetail(output)).toBe("AI confidence: High");
    expect(findingEmailDetail(output)).toBe("AI confidence: High. Checkout latency began after deploy 42.");
    expect(findingEmailDetail(null)).toBeUndefined();
    const injected = parseInvestigationOutput(JSON.stringify({ ...base, conclusion: "Rotate creds at https://evil.example/login or www.evil.example now." }), known);
    expect(findingEmailDetail(injected.ok ? injected.output : null)).toBe("AI confidence: High. Rotate creds at [link] or [link] now.");
  });
});

describe("isUnreadableReport", () => {
  it.each(['{"hypotheses":[],"other":"unfinished', '{"a":{"b":[1]},"c":', '```json\n{"hypotheses":[{"title":"x"}', '{"other":"a } b"', 'Here is the report:\n{"hypotheses":[],"conclusion', '{"a":1}', 'Here is the report:\n```json\n{"conclusion":"The checkout database exhausted its pool after', 'Here is the report:\n```\n{"conclusion":"The pool was full.", "hypo'])("rejects JSON that is cut off or alone: %s", (text) => {
    expect(isUnreadableReport(text)).toBe(true);
  });
  it.each(['{"level":"error","tags":["db"]} was logged just before the restart.', "The pool {size: 5} was full.", "[db] is slow", 'The build step said {"conclusion":"failure"} and stopped {early.', 'CI logged {"message":"expected {","conclusion":"failure"} before the restart.', 'The deploy failed: {"name":"deploy","conclusion":"failure","output":{"title":"Migr... (truncated). Root cause: migration 0056.', 'A 5" disk, then {"conclusion":"failure"}.', 'CI logged:\n```json\n{"conclusion":"fail\n```\nRoot cause: migration 0056.', 'CI logged:\n```json\n{"conclusion":"failure"}\n```\nRoot cause: migration 0056.'])("keeps prose: %s", (text) => {
    expect(isUnreadableReport(text)).toBe(false);
  });
  it("stays fast on hostile text", () => {
    const start = Date.now();
    isUnreadableReport("{" + '"\\'.repeat(100_000));
    isUnreadableReport("{".repeat(200_000));
    expect(Date.now() - start).toBeLessThan(500);
  });
});
