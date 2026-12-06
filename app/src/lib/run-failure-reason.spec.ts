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

  it("keeps the app's own messages on Cloud and replaces anything else, even text that mentions cancel", () => {
    delete process.env.SELF_HOSTED;
    expect(publicRunFailureReason("error", "Timed out waiting for the test report", false)).toBe("Timed out waiting for the test report");
    expect(publicRunFailureReason("failed", "Test abc-1 is not a performance test and cannot be executed in a k6 job", false)).toContain("not a performance test");
    expect(publicRunFailureReason("error", "Execution cancelled by user", false)).toBe("Execution cancelled by user");
    for (const infra of ["Pod deleted during execution (cancelled)", "The operation was canceled. 10.43.0.1:443", "context canceled"]) {
      expect(publicRunFailureReason("failed", infra, false)).toBe(CLOUD_RUN_FAILURE_REASON);
    }
  });

  it("words the Cloud fallback neutrally, without claiming the run never started", () => {
    expect(CLOUD_RUN_FAILURE_REASON).not.toMatch(/could not start/i);
  });
});
