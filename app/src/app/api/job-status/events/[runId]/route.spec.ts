/** @jest-environment node */

const mockLimit = jest.fn();
const mockRunFind = jest.fn();
const mockReportFind = jest.fn();
jest.mock("@/utils/db", () => {
  const chain = { from: () => chain, leftJoin: () => chain, where: () => chain, limit: (...a: unknown[]) => mockLimit(...a) };
  return { db: { select: () => chain, query: { runs: { findFirst: (...a: unknown[]) => mockRunFind(...a) }, reports: { findFirst: (...a: unknown[]) => mockReportFind(...a) } } } };
});
jest.mock("@/lib/queue-event-hub", () => ({ getQueueEventHub: jest.fn() }));
jest.mock("@/lib/auth-context", () => ({ requireAuthContext: jest.fn(), isAuthError: () => false, authErrorStatus: () => 500 }));
jest.mock("@/lib/deletion/visibility", () => ({ liveRunOfLiveJob: jest.fn() }));
const mockCanView = jest.fn((..._args: unknown[]) => true);
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: (...a: unknown[]) => mockCanView(...a) }));

import { getQueueEventHub } from "@/lib/queue-event-hub";
import { requireAuthContext } from "@/lib/auth-context";
import { CLOUD_RUN_FAILURE_REASON } from "@/lib/run-failure-reason";
import { GET } from "./route";

const runId = "00000000-0000-4000-8000-000000000001";

// The first frame after ": connected" is the run's current state.
async function initialFrame() {
  mockLimit.mockResolvedValue([{ runId, runProjectId: "p", jobId: null, jobOrgId: null, jobProjectId: null }]);
  (requireAuthContext as jest.Mock).mockResolvedValue({ organizationId: "o", project: { id: "p" } });
  (getQueueEventHub as jest.Mock).mockReturnValue({ ready: async () => undefined, subscribe: () => jest.fn() });
  const abort = new AbortController();
  const response = await GET(new Request(`http://localhost/api/job-status/events/${runId}`, { signal: abort.signal }));
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  await reader.read(); // connected
  const chunk = decoder.decode((await reader.read()).value);
  abort.abort();
  return JSON.parse(chunk.replace(/^data: /, ""));
}

describe("job-status events for one run: failure text", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.SELF_HOSTED;
    mockRunFind.mockResolvedValue({ id: runId, status: "failed", errorDetails: "connect ECONNREFUSED 10.43.0.1:443" });
  });

  it("hides raw infrastructure text when the run has no stored report", async () => {
    mockReportFind.mockResolvedValue({ s3Url: null });
    expect((await initialFrame()).errorDetails).toBe(CLOUD_RUN_FAILURE_REASON);
  });

  it("keeps the stored text when the run has a report", async () => {
    mockReportFind.mockResolvedValue({ s3Url: "http://rustfs/r/index.html" });
    expect((await initialFrame()).errorDetails).toContain("ECONNREFUSED");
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

describe("job-status events for one run: permission", () => {
  it("returns 403 when the role may not view runs, before the run is looked up", async () => {
    jest.clearAllMocks();
    mockCanView.mockReturnValueOnce(false);
    (requireAuthContext as jest.Mock).mockResolvedValue({ organizationId: "o", project: { id: "p" } });
    const response = await GET(new Request(`http://localhost/api/job-status/events/${runId}`));
    expect(response.status).toBe(403);
    expect(mockCanView).toHaveBeenCalledWith("job", "view", expect.objectContaining({ organizationId: "o" }));
    expect(mockLimit).not.toHaveBeenCalled();
  });

  it.each([
    ["the run belongs to another project of the same organization", { runProjectId: "p2", jobOrgId: "o", jobProjectId: "p2" }],
    ["the run's job belongs to another organization", { runProjectId: "p", jobOrgId: "o2", jobProjectId: "p" }],
  ])("returns 403 and opens no stream when %s", async (_name, owner) => {
    jest.clearAllMocks();
    mockLimit.mockResolvedValue([{ runId, jobId: "job-2", ...owner }]);
    (requireAuthContext as jest.Mock).mockResolvedValue({ organizationId: "o", project: { id: "p" } });
    (getQueueEventHub as jest.Mock).mockReturnValue({ ready: async () => undefined, subscribe: () => jest.fn() });
    const response = await GET(new Request(`http://localhost/api/job-status/events/${runId}`));
    expect(response.status).toBe(403);
    expect(getQueueEventHub).not.toHaveBeenCalled();
    expect(mockRunFind).not.toHaveBeenCalled();
  });
});

it("ends a stream after 15 minutes, so lost access is noticed when the browser reconnects", async () => {
  jest.clearAllMocks();
  jest.useFakeTimers();
  try {
    const unsubscribe = jest.fn();
    mockLimit.mockResolvedValue([{ runId, runProjectId: "p", jobId: null, jobOrgId: null, jobProjectId: null }]);
    mockRunFind.mockResolvedValue({ id: runId, status: "running" });
    (requireAuthContext as jest.Mock).mockResolvedValue({ organizationId: "o", project: { id: "p" } });
    (getQueueEventHub as jest.Mock).mockReturnValue({ ready: async () => undefined, subscribe: () => unsubscribe });
    const reader = (await GET(new Request(`http://localhost/api/job-status/events/${runId}`))).body!.getReader();
    await jest.advanceTimersByTimeAsync(15 * 60_000 - 1);
    expect(unsubscribe).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    let end = await reader.read();
    while (!end.done) end = await reader.read();
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

it("ends a stream after 15 minutes even while its first database read hangs", async () => {
  jest.clearAllMocks();
  jest.useFakeTimers();
  try {
    const unsubscribe = jest.fn();
    mockLimit.mockResolvedValue([{ runId, runProjectId: "p", jobId: null, jobOrgId: null, jobProjectId: null }]);
    mockRunFind.mockReturnValue(new Promise(() => undefined));
    (requireAuthContext as jest.Mock).mockResolvedValue({ organizationId: "o", project: { id: "p" } });
    (getQueueEventHub as jest.Mock).mockReturnValue({ ready: async () => undefined, subscribe: () => unsubscribe });
    await GET(new Request(`http://localhost/api/job-status/events/${runId}`));
    await jest.advanceTimersByTimeAsync(15 * 60_000);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});
