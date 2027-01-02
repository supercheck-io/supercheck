/** @jest-environment node */

const mockRun = jest.fn();
jest.mock("@/utils/db", () => ({
  db: {
    query: {
      runs: { findFirst: () => mockRun() },
      projects: { findFirst: async () => ({ id: "any", name: "P", organizationId: "org-1" }) },
      jobs: { findFirst: async () => null },
      tests: { findFirst: async () => null },
    },
  },
}));
jest.mock("@/lib/queue-event-hub", () => ({ getQueueEventHub: jest.fn() }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(),
  isAuthError: () => false,
  authErrorStatus: () => 500,
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));

import { getQueueEventHub } from "@/lib/queue-event-hub";
import { requireAuthContext } from "@/lib/auth-context";
import { GET } from "./route";

/** Opens the stream for project-1; `sees` tells whether a run of the given project reaches the caller. */
async function openStream(caller: { isCliAuth: boolean; userRole: string }) {
  jest.mocked(requireAuthContext).mockResolvedValue({
    organizationId: "org-1",
    isCliAuth: caller.isCliAuth,
    project: { id: "project-1", userRole: caller.userRole },
  } as never);
  const unsubscribe = jest.fn();
  const hub = { ready: jest.fn().mockResolvedValue(undefined), subscribe: jest.fn().mockReturnValue(unsubscribe) };
  jest.mocked(getQueueEventHub).mockReturnValue(hub as never);
  const abort = new AbortController();
  const response = await GET(new Request("http://localhost/api/executions/events", { signal: abort.signal }));
  const reader = response.body!.getReader();
  const read = async () => new TextDecoder().decode((await reader.read()).value);
  expect(await read()).toBe(": connected\n\n");
  const send = (runId: string, projectId: string) => {
    mockRun.mockResolvedValueOnce({ id: runId, projectId, jobId: null, metadata: {}, startedAt: null });
    return hub.subscribe.mock.calls[0][0]({ category: "job", event: "active", status: "running", queueJobId: runId });
  };
  return {
    reader,
    unsubscribe,
    close: () => abort.abort(),
    /** The caller's own run follows, so the stream is known to work when the other one is held back. */
    sees: async (projectId: string) => {
      await send("other", projectId);
      await send("own", "project-1");
      return JSON.parse((await read()).replace(/^data: /, "")).runId === "other";
    },
  };
}

it.each([
  ["an organization admin in the app", false, "org_admin", true],
  ["an organization admin's CLI token", true, "org_admin", false],
  ["a project editor", false, "project_editor", false],
])("%s sees runs of other projects: isCliAuth=%s role=%s -> %s", async (_name, isCliAuth, userRole, seesOthers) => {
  const stream = await openStream({ isCliAuth, userRole });
  expect(await stream.sees("project-2")).toBe(seesOthers);
  stream.close();
});

it("ends after 15 minutes, so a removed member's access is checked again", async () => {
  jest.useFakeTimers();
  try {
    const stream = await openStream({ isCliAuth: false, userRole: "org_admin" });
    jest.advanceTimersByTime(15 * 60 * 1000 - 1);
    expect(stream.unsubscribe).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(stream.unsubscribe).toHaveBeenCalledTimes(1);
    let last = await stream.reader.read();
    while (!last.done) last = await stream.reader.read();
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});
