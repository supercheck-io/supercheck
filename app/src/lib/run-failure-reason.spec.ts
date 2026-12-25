/** @jest-environment node */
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

  it("keeps the worker's curated k6-deleted, stalled and unconfirmed-capacity messages on Cloud", () => {
    delete process.env.SELF_HOSTED;
    for (const message of [
      "The job was deleted while this run was in progress.",
      "Execution timed out - marked as stalled by automatic recovery",
      "Execution capacity was full and the run could not be confirmed as not started, so it was not retried",
      "The files this run produced are larger than 100 MB, so its report could not be saved",
      "The execution cluster stopped answering while the test was running",
      "No test found in the script of: Login, Checkout",
      "The tests ended without writing a report. A script that calls process.exit() can cause this.",
      "The report of this run is damaged or too large, so its result could not be read.",
      "12 failed. The report of this run is damaged or too large, so its result could not be read.",
      "k6's summary.json is damaged or too large (over 10 MB or 250,000 entries), so the result of this run could not be read.",
    ]) {
      expect(publicRunFailureReason("error", message, false)).toBe(message);
    }
  });

  it("keeps a timed-out run's timeout text on Cloud but hides it when anything is appended", () => {
    delete process.env.SELF_HOSTED;
    for (const message of ["Execution timed out after 30000ms", "k6 execution timed out before completion."]) {
      expect(publicRunFailureReason("error", message, false)).toBe(message);
    }
    expect(publicRunFailureReason("error", "Execution timed out after 30000ms; host 10.0.0.1", false)).toBe(CLOUD_RUN_FAILURE_REASON);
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

describe("publicRunFailureReason allow-list built from source", () => {
  beforeEach(() => delete process.env.SELF_HOSTED);
  const { validateK6Script } = jest.requireActual("./k6-validator") as typeof import("./k6-validator");
  const shown = (text: string) => publicRunFailureReason("failed", text, false) === text;

  it("keeps the app's fixed queue, variable, location and discard messages", () => {
    const { getExecutionQueueRunError, ExecutionQueueError, QUEUE_FAILED_MESSAGE, QUEUED_RUN_LOST_MESSAGE, QUEUED_RUN_UNREADABLE_MESSAGE } = jest.requireActual("./execution-errors");
    const { workloadUnavailableMessage } = jest.requireActual("./location-workload-message");
    for (const code of ["capacity_exceeded", "capacity_unavailable", "queue_unavailable", "agent_workers_pending"]) {
      expect(shown(getExecutionQueueRunError(new ExecutionQueueError(code, "")))).toBe(true);
    }
    for (const w of ["monitor", "browser", "k6"]) expect(shown(workloadUnavailableMessage(w))).toBe(true);
    for (const m of [QUEUE_FAILED_MESSAGE, QUEUED_RUN_LOST_MESSAGE, QUEUED_RUN_UNREADABLE_MESSAGE, "Invalid k6 script", "Project variables could not be resolved", "Project variables could not be resolved: API_KEY, BASE_URL"]) {
      expect(shown(m)).toBe(true);
    }
  });

  it("keeps every fixed message the real k6 validator writes, but not its transpiler output", () => {
    const scripts = [
      "export const options = { vus: 99999, duration: '10h' }; import http from 'k6/http'; export default function(){}",
      "import fs from 'fs'; import http from 'k6/http'; import { test } from '@playwright/test'; export default function(){ readFile('x'); }",
      "import { browser } from 'k6/browser'; import http from 'k6/http'; export const foo = 1;",
      "console.log('no k6');",
    ];
    const errors = [
      ...scripts.flatMap((s) => validateK6Script(s).errors),
      ...validateK6Script("import http from 'k6/http'; export default function(){}", { selectedTestType: "browser" }).errors,
    ];
    expect(errors.length).toBeGreaterThanOrEqual(5);
    for (const e of errors) expect({ e, shown: shown(e) }).toEqual({ e, shown: true });
    expect(shown("Syntax error: Unexpected token at 10.0.0.1")).toBe(false);
  });

  it("keeps the k6 limit message when the validator prints a number in scientific notation", () => {
    const errors = validateK6Script("export const options = { vus: 1e21 }; import http from 'k6/http'; export default function(){}").errors;
    expect(errors[0]).toContain("1e+21");
    expect(shown(errors[0])).toBe(true);
    expect(shown('k6 option "vus" (1e+21) exceeds the maximum of 1000 virtual users. 10.0.0.1')).toBe(false);
  });

  it("replaces a known message with anything appended", () => {
    expect(publicRunFailureReason("failed", "Test x is not a performance test and cannot be executed in a k6 job; 10.0.0.1", false)).toBe(CLOUD_RUN_FAILURE_REASON);
    expect(shown("Project variables could not be resolved: a, 10.0.0.1:443")).toBe(false);
    expect(shown("Execution queue capacity reached: 10.0.0.1")).toBe(false);
  });

  it("keeps the worker's fixed messages", () => {
    for (const m of ["No valid test scripts found to execute for this job.", "Interrupted by worker restart", "Execution capacity stayed full for 30 minutes; the run was not started", "Organization execution capacity stayed occupied; the run was not started"]) {
      expect(shown(m)).toBe(true);
    }
  });
});

describe("worker variable-resolution message", () => {
  beforeEach(() => delete process.env.SELF_HOSTED);
  const shown = (text: string) => publicRunFailureReason("error", text, false) === text;

  it("keeps the key-only message on Cloud, but not anything else after it", () => {
    for (const m of [
      "Failed to securely resolve project variables",
      "Failed to securely resolve project variables: variable 'API_KEY' could not be resolved",
      "Failed to securely resolve project variables: variable 'a.b' could not be resolved; secret 'TOKEN' could not be decrypted",
    ]) expect(shown(m)).toBe(true);
    for (const m of [
      "Failed to securely resolve project variables: connect ECONNREFUSED 10.43.0.1:5432",
      "Failed to securely resolve project variables: variable 'A' could not be resolved; 10.0.0.1",
      "Failed to securely resolve project variables: variable 'A B' could not be resolved",
    ]) expect(shown(m)).toBe(false);
  });
});

// The worker filters job alerts with its own copy of the list (it cannot import the app). Read its source as
// text, as scripts/cancellation-marker.spec.ts does, so the two cannot drift.
describe("worker job-alert allow-list", () => {
  beforeEach(() => delete process.env.SELF_HOSTED);
  const source = jest.requireActual<typeof import("node:fs")>("node:fs").readFileSync(
    jest.requireActual<typeof import("node:path")>("node:path").join(__dirname, "../../../worker/src/common/run-failure-reason.ts"),
    "utf8",
  );

  it("uses the same generic reason as the app", () => {
    const worker = /export const CLOUD_JOB_FAILURE_REASON =\s*'([^']+)';/.exec(source)?.[1];
    expect(worker).toBe(CLOUD_RUN_FAILURE_REASON);
  });

  it("lists only messages the app also keeps", () => {
    const set = /const WORKER_FAILURE_MESSAGES = new Set\(\[([\s\S]*?)\]\);/.exec(source)?.[1] ?? "";
    // A message with an apostrophe is in double quotes.
    const messages = [...set.matchAll(/^\s*(['"])(.+?)\1,/gm)].map((m) => m[2]);
    expect(messages.length).toBeGreaterThanOrEqual(9);
    expect(messages).toHaveLength(set.split("\n").filter((line) => line.trim() && !line.trim().startsWith("//")).length);
    for (const m of messages) expect({ m, kept: publicRunFailureReason("error", m, false) === m }).toEqual({ m, kept: true });
  });

  it("keeps every reason a scheduled run is given when it cannot be queued", () => {
    const { getExecutionQueueRunError, ExecutionQueueError } = jest.requireActual("./execution-errors");
    for (const code of ["capacity_exceeded", "capacity_unavailable", "queue_unavailable", "agent_workers_pending"] as const) {
      expect(source).toContain(`'${getExecutionQueueRunError(new ExecutionQueueError(code, ""))}',`);
    }
  });

  it("matches only what the app also keeps, for each of its patterns", () => {
    const block = /const WORKER_FAILURE_PATTERNS = \[([\s\S]*?)\n\];/.exec(source)?.[1] ?? "";
    const patterns = [...block.matchAll(/^\s*\/(\^.+\$)\/,$/gm)].map((m) => m[1]);
    expect(patterns).toHaveLength(4);
    const app = jest.requireActual<typeof import("node:fs")>("node:fs").readFileSync(`${__dirname}/run-failure-reason.ts`, "utf8");
    for (const p of patterns) expect({ p, inApp: app.includes(`/${p}/`) }).toEqual({ p, inApp: true });
  });
});
