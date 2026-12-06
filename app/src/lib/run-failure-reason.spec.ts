import { CLOUD_RUN_FAILURE_REASON, publicRunFailureReason } from "./run-failure-reason";
import { RUN_CANCELLATION_MARKER } from "./run-cancellation-marker";

const raw = "Unable to verify Kubernetes execution state for r1: connect ECONNREFUSED 10.43.0.1:443";

describe("publicRunFailureReason", () => {
  const original = process.env.SELF_HOSTED;
  afterEach(() => {
    if (original === undefined) delete process.env.SELF_HOSTED;
    else process.env.SELF_HOSTED = original;
  });

  it("hides raw infrastructure text on Cloud", () => {
    delete process.env.SELF_HOSTED;
    expect(publicRunFailureReason("failed", raw, false)).toBe(CLOUD_RUN_FAILURE_REASON);
    expect(publicRunFailureReason("error", raw, false)).not.toContain("10.43.0.1");
  });

  it("shows the stored text when self-hosted", () => {
    process.env.SELF_HOSTED = "true";
    expect(publicRunFailureReason("failed", raw, false)).toBe(raw);
  });

  it("keeps billing blocks, cancellations and empty values on Cloud", () => {
    delete process.env.SELF_HOSTED;
    expect(publicRunFailureReason("blocked", "spending limit reached", false)).toBe("spending limit reached");
    expect(publicRunFailureReason("error", RUN_CANCELLATION_MARKER, false)).toBe(RUN_CANCELLATION_MARKER);
    expect(publicRunFailureReason("failed", null, false)).toBeNull();
    expect(publicRunFailureReason("failed", "", false)).toBeNull();
  });

  it("keeps the user's own test failure text when the run has a report", () => {
    delete process.env.SELF_HOSTED;
    expect(publicRunFailureReason("failed", "expect failed", true)).toBe("expect failed");
  });
});
