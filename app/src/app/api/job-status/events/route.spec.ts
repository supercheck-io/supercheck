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

/** Opens the stream for project-1 of org-1; `send` pushes one queue event into it, `next` reads one frame from it. */
async function openStream() {
  mockRequireAuthContext.mockResolvedValue({ organizationId: "org-1", project: { id: "project-1" } });
  const unsubscribe = jest.fn();
  const hub = { ready: jest.fn().mockResolvedValue(undefined), subscribe: jest.fn().mockReturnValue(unsubscribe) };
  mockGetQueueEventHub.mockReturnValue(hub);
  const abort = new AbortController();
  const response = await GET(new Request("http://localhost/api/job-status/events", { signal: abort.signal }));
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const next = async () => decoder.decode((await reader.read()).value);
  expect(await next()).toBe(": connected\n\n");
  return {
    send: (event: Record<string, unknown>) =>
      hub.subscribe.mock.calls[0][0]({ category: "job", queue: "q", event: "completed", status: "passed", queueJobId: "run-1", ...event }),
    next: async () => JSON.parse((await next()).replace(/^data: /, "")),
    unsubscribe,
    close: () => abort.abort(),
  };
}

/** Sends one queue event through a new stream and returns the payload the client receives. */
async function payloadFor(row: Record<string, unknown>, event: Record<string, unknown>) {
  mockLimit.mockResolvedValue([row]);
  const stream = await openStream();
  await stream.send(event);
  const payload = await stream.next();
  stream.close();
  return payload;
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

it("ends after 15 minutes, so a removed member's access is checked again", async () => {
  jest.useFakeTimers();
  try {
    const stream = await openStream();
    jest.advanceTimersByTime(15 * 60 * 1000 - 1);
    expect(stream.unsubscribe).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(stream.unsubscribe).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

describe("job-status events: runs of other customers", () => {
  it.each([
    ["another project of the same organization", { runProjectId: "project-2", jobOrgId: "org-1" }],
    ["a job of another organization", { runProjectId: "project-1", jobOrgId: "org-2" }],
  ])("sends nothing for a run of %s", async (_name, owner) => {
    const stream = await openStream();
    mockLimit.mockResolvedValueOnce([runRow({ runId: "foreign-run", runJobId: "job-2", jobName: "Secret", ...owner })]);
    await stream.send({ queueJobId: "foreign-run" });
    // The next frame must be the caller's own run, so the stream is known to work.
    mockLimit.mockResolvedValueOnce([runRow({})]);
    await stream.send({ queueJobId: "run-1" });
    expect((await stream.next()).runId).toBe("run-1");
    stream.close();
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
