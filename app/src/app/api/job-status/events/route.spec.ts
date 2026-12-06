/** @jest-environment node */

const mockLimit = jest.fn();
jest.mock("@/utils/db", () => {
  const chain = { from: () => chain, leftJoin: () => chain, where: () => chain, limit: (...args: unknown[]) => mockLimit(...args) };
  return { db: { select: () => chain } };
});

jest.mock("@/lib/queue-event-hub", () => ({
  getQueueEventHub: jest.fn(),
}));

jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(),
  isAuthError: () => false,
  authErrorStatus: () => 500,
}));

jest.mock("@/lib/rbac/middleware", () => ({
  checkPermissionWithContext: () => true,
}));

import { getQueueEventHub } from "@/lib/queue-event-hub";
import { requireAuthContext } from "@/lib/auth-context";
import { GET } from "./route";

const mockGetQueueEventHub = getQueueEventHub as jest.Mock;
const mockRequireAuthContext = requireAuthContext as jest.Mock;

const runRow = (overrides: Record<string, unknown>) => ({
  runId: "run-1",
  runProjectId: "project-1",
  runJobId: null,
  runMetadata: {},
  runErrorDetails: null,
  jobName: null,
  jobType: null,
  jobProjectId: null,
  jobOrgId: null,
  ...overrides,
});

/** Opens the stream, sends one queue event through it and returns the payload the client receives. */
async function payloadFor(row: Record<string, unknown>, event: Record<string, unknown>) {
  mockLimit.mockResolvedValue([row]);
  mockRequireAuthContext.mockResolvedValue({ organizationId: "org-1", project: { id: "project-1" } });
  const hub = { ready: jest.fn().mockResolvedValue(undefined), subscribe: jest.fn().mockReturnValue(jest.fn()) };
  mockGetQueueEventHub.mockReturnValue(hub);
  const abort = new AbortController();
  const response = await GET(new Request("http://localhost/api/job-status/events", { signal: abort.signal }));
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  expect(decoder.decode((await reader.read()).value)).toBe(": connected\n\n");
  await hub.subscribe.mock.calls[0][0]({ category: "job", queue: "q", event: "completed", status: "passed", queueJobId: "run-1", ...event });
  const chunk = decoder.decode((await reader.read()).value);
  abort.abort();
  return JSON.parse(chunk.replace(/^data: /, ""));
}

describe("job-status events: hasJobId", () => {
  beforeEach(() => jest.clearAllMocks());

  it("marks a job run as a job run when the event lost its job link, and names the run's job", async () => {
    const payload = await payloadFor(
      runRow({ runJobId: "job-1", jobName: "Nightly", jobType: "playwright", jobOrgId: "org-1" }),
      { entityId: undefined },
    );
    expect(payload).toMatchObject({ runId: "run-1", jobId: "job-1", hasJobId: true });
  });

  it("keeps a playground run out of job refreshes even though its event carries a test ID", async () => {
    // The hub sets entityId to metadata.testId (or the run ID) for runs without a job, so entityId never means a job.
    const payload = await payloadFor(runRow({ runMetadata: { source: "playground", testId: "test-1" } }), { entityId: "test-1" });
    expect(payload).toMatchObject({ jobId: "test-1", hasJobId: false });
  });

  it("never forwards the raw queue failure text or return value to the browser", async () => {
    const payload = await payloadFor(runRow({ runJobId: "job-1", jobOrgId: "org-1" }), {
      status: "failed",
      failedReason: "connect ECONNREFUSED 10.43.0.1:443",
      returnValue: { error: "connect ECONNREFUSED 10.43.0.1:443" },
    });
    expect(JSON.stringify(payload)).not.toContain("10.43.0.1");
    expect(payload).not.toHaveProperty("failedReason");
    expect(payload).not.toHaveProperty("returnValue");
  });
});

// Cloud is the mode these specs assert; a developer's .env may set SELF_HOSTED=true.
const originalSelfHosted = process.env.SELF_HOSTED;
beforeAll(() => {
  process.env.SELF_HOSTED = "false";
});
afterAll(() => {
  if (originalSelfHosted === undefined) delete process.env.SELF_HOSTED;
  else process.env.SELF_HOSTED = originalSelfHosted;
});
