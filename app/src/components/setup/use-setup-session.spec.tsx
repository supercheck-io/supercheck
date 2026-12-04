import { act, renderHook } from "@testing-library/react";
import { toast } from "sonner";

import { makeResponse, PROJECT_ID } from "./test-fixtures";
import { createWrapper } from "./test-wrapper";
import { useSetupLock, useSetupSession } from "./use-setup-session";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

const ID_A = "00000000-0000-4000-8000-00000000000a";
const TAB = "00000000-0000-4000-8000-0000000000aa";
const ID_B = "00000000-0000-4000-8000-00000000000b";
const fetchMock = jest.fn();
const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => ({ ok: status < 400, status, json: async () => body, headers: { get: (name: string) => headers[name] ?? null } });
const puts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "PUT").map(([, init]) => JSON.parse(init.body));

beforeEach(() => {
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
});

const setup = () => {
  const initial = makeResponse({}, { status: "in_progress", updatedAt: "t0" }).state;
  return renderHook(() => useSetupSession(PROJECT_ID, initial, TAB, 10), { wrapper: createWrapper().Wrapper });
};

describe("useSetupSession flush", () => {
  it("resolves true when saved and false when the write failed, and sends the tab token", async () => {
    fetchMock.mockResolvedValueOnce(reply(500, { error: "boom" }));
    fetchMock.mockResolvedValueOnce(reply(200, makeResponse({}, { updatedAt: "t1" })));
    const { result } = setup();
    act(() => result.current.patch({ currentStep: "alerts" }));
    let first = true;
    await act(async () => { first = await result.current.flush(); });
    expect(first).toBe(false);
    let second = false;
    await act(async () => { second = await result.current.flush(); });
    expect(second).toBe(true);
    expect(puts().every((body) => body.lockToken === TAB)).toBe(true);
  });
});

describe("useSetupSession 409 with a status change", () => {
  it("keeps a Dismiss through a conflict and saves it on the server version", async () => {
    const server = makeResponse({}, { status: "in_progress", updatedAt: "t-server" });
    fetchMock.mockResolvedValueOnce(reply(409, { error: "conflict", state: server.state }));
    fetchMock.mockResolvedValueOnce(reply(200, makeResponse({}, { status: "dismissed", updatedAt: "t-new" })));
    const { result } = setup();
    act(() => result.current.patch({ status: "dismissed" }));
    let ok = false;
    await act(async () => { ok = await result.current.flush(); });
    const sent = puts();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ status: "dismissed", expectedUpdatedAt: "t-server" });
    expect(ok).toBe(true);
  });
});

describe("useSetupSession 409 with the automatic start", () => {
  it("does not reopen a setup that another tab dismissed", async () => {
    const server = makeResponse({}, { status: "dismissed", updatedAt: "t-server" });
    fetchMock.mockResolvedValueOnce(reply(409, { error: "conflict", state: server.state }));
    const { result } = setup();
    act(() => result.current.patch({ status: "in_progress" }));
    let ok = false;
    await act(async () => { ok = await result.current.flush(); });
    expect(puts()).toHaveLength(1);
    expect(ok).toBe(true);
    expect(result.current.status).toBe("dismissed");
  });
});

describe("useSetupSession 409 twice with a status change", () => {
  it("stops after the second conflict, keeps the Dismiss pending and reports the failure", async () => {
    const server = makeResponse({}, { status: "in_progress", updatedAt: "t-server" });
    fetchMock.mockResolvedValue(reply(409, { error: "conflict", state: server.state }));
    const { result } = setup();
    act(() => result.current.patch({ status: "dismissed" }));
    let ok = true;
    await act(async () => { ok = await result.current.flush(); });
    expect(ok).toBe(false);
    expect(puts()).toHaveLength(2);
    expect(result.current.saveState).toBe("error");
    fetchMock.mockResolvedValueOnce(reply(200, makeResponse({}, { status: "dismissed", updatedAt: "t-new" })));
    await act(async () => { ok = await result.current.flush(); });
    expect(puts()[2].status).toBe("dismissed");
  });
});

describe("useSetupSession recordCreated", () => {
  it("keeps a locally created id through a 409 and re-saves it on the server version", async () => {
    const server = makeResponse({}, { status: "in_progress", updatedAt: "t-server", draft: { created: { "monitor:other": ID_B } } });
    fetchMock.mockResolvedValueOnce(reply(409, { error: "conflict", state: server.state }));
    fetchMock.mockResolvedValueOnce(reply(200, makeResponse({}, { updatedAt: "t-new", draft: { created: { "monitor:a": ID_A, "monitor:other": ID_B } } })));
    const { result } = setup();
    await act(async () => { await result.current.recordCreated("monitor:a", ID_A); });
    const sent = puts();
    expect(sent).toHaveLength(2);
    expect(sent[1].expectedUpdatedAt).toBe("t-server");
    expect(sent[1].draft.created).toEqual({ "monitor:a": ID_A, "monitor:other": ID_B });
    expect(result.current.getCreated()).toEqual({ "monitor:a": ID_A, "monitor:other": ID_B });
  });

  it("coalesces rapid calls into one PUT", async () => {
    fetchMock.mockResolvedValue(reply(200, makeResponse({}, { updatedAt: "t1" })));
    const { result } = setup();
    await act(async () => {
      await Promise.all([result.current.recordCreated("monitor:a", ID_A), result.current.recordCreated("monitor:b", ID_B)]);
    });
    expect(puts()).toHaveLength(1);
    expect(puts()[0].draft.created).toEqual({ "monitor:a": ID_A, "monitor:b": ID_B });
  });

  it("retries a 429 after Retry-After, at most three times", async () => {
    jest.useFakeTimers();
    try {
      fetchMock.mockResolvedValueOnce(reply(429, { error: "Too many requests" }, { "Retry-After": "7" }));
      fetchMock.mockResolvedValueOnce(reply(200, makeResponse({}, { updatedAt: "t1" })));
      const { result } = setup();
      act(() => result.current.patch({ currentStep: "alerts" }));
      let ok: Promise<boolean> = Promise.resolve(false);
      act(() => { ok = result.current.flush(); });
      await act(async () => { await jest.advanceTimersByTimeAsync(6_000); });
      expect(puts()).toHaveLength(1);
      await act(async () => { await jest.advanceTimersByTimeAsync(1_000); });
      expect(await ok).toBe(true);
      expect(puts()).toHaveLength(2);

      fetchMock.mockReset();
      fetchMock.mockResolvedValue(reply(429, { error: "Too many requests" }, { "Retry-After": "120" }));
      act(() => result.current.patch({ currentStep: "monitors" }));
      act(() => { ok = result.current.flush(); });
      await act(async () => { await jest.advanceTimersByTimeAsync(3 * 30_000); });
      expect(await ok).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    } finally {
      jest.useRealTimers();
    }
  });

  it("reports the save it waited for, not a later save's outcome", async () => {
    jest.useFakeTimers();
    try {
      fetchMock.mockResolvedValueOnce(reply(200, makeResponse({}, { updatedAt: "t1" })));
      fetchMock.mockResolvedValueOnce(reply(500, { error: "boom" }));
      const { result } = setup();
      const a = result.current.recordCreated("monitor:a", ID_A).then(() => "ok", () => "failed");
      await act(async () => { await jest.advanceTimersByTimeAsync(100); });
      const b = result.current.recordCreated("monitor:b", ID_B).then(() => "ok", () => "failed");
      await act(async () => { await jest.advanceTimersByTimeAsync(200); });
      expect(await a).toBe("ok");
      expect(await b).toBe("failed");
    } finally {
      jest.useRealTimers();
    }
  });

  it("rejects when the write did not persist, so the runner shows the item as failed", async () => {
    fetchMock.mockResolvedValue(reply(500, { error: "boom" }));
    const { result } = setup();
    await act(async () => {
      await expect(result.current.recordCreated("monitor:a", ID_A)).rejects.toThrow(/could not be saved/);
    });
    expect(result.current.saveState).toBe("error");
    // The id stays in the local draft and is still dirty for the next flush.
    expect(result.current.getCreated()).toEqual({ "monitor:a": ID_A });
  });

  it("rejects when the re-save after a 409 conflicts again", async () => {
    const server = makeResponse({}, { updatedAt: "t-server" }).state;
    fetchMock.mockResolvedValue(reply(409, { error: "conflict", state: server }));
    const { result } = setup();
    await act(async () => {
      await expect(result.current.recordCreated("monitor:a", ID_A)).rejects.toThrow();
    });
  });

  it("resolves when the server version already holds the id", async () => {
    const server = makeResponse({}, { updatedAt: "t-server", draft: { created: { "monitor:a": ID_A } } });
    fetchMock.mockResolvedValueOnce(reply(409, { error: "conflict", state: server.state }));
    const { result } = setup();
    await act(async () => { await result.current.recordCreated("monitor:a", ID_A); });
    expect(puts()).toHaveLength(1);
  });
});

describe("useSetupSession adoptServerVersion and 409 merge", () => {
  const T1 = "2026-01-01T00:00:00.000Z";
  const T2 = "2026-01-01T00:01:00.000Z";
  it("sends the adopted version with the next save and ignores an older one", async () => {
    fetchMock.mockResolvedValue(reply(200, makeResponse({}, { updatedAt: T2 })));
    const { result } = setup();
    act(() => result.current.adoptServerVersion(T1));
    act(() => result.current.adoptServerVersion("2025-01-01T00:00:00.000Z"));
    act(() => result.current.patchDraft((d) => ({ ...d, tests: { requirements: [{ title: "Ticked" }] } })));
    await act(async () => { await result.current.flush(); });
    expect(puts()[0].expectedUpdatedAt).toBe(T1);
  });
  it("keeps local ticked requirements over the server copy on a 409", async () => {
    const server = makeResponse({}, { updatedAt: T2, draft: { tests: { requirements: [], suggestions: [{ title: "S" }] } } });
    fetchMock.mockResolvedValueOnce(reply(409, { error: "conflict", state: server.state }));
    fetchMock.mockResolvedValueOnce(reply(200, makeResponse({}, { updatedAt: "t3" })));
    const { result } = setup();
    act(() => result.current.patchDraft((d) => ({ ...d, tests: { requirements: [{ title: "Ticked" }] } })));
    await act(async () => { await result.current.flush(); });
    expect(result.current.draft.tests?.requirements).toEqual([{ title: "Ticked" }]);
    expect(result.current.draft.tests?.suggestions).toEqual([{ title: "S" }]);
    expect(puts()[1].draft.tests.requirements).toEqual([{ title: "Ticked" }]);
  });
});

describe("useSetupSession 409 with server-saved suggestions", () => {
  const sug = [{ title: "Login works" }];
  it("keeps the server's tests.suggestions and stays quiet when the tab already holds them", async () => {
    const server = makeResponse({}, { updatedAt: "t-server", draft: { tests: { requirements: [], suggestions: sug } } });
    fetchMock.mockResolvedValueOnce(reply(409, { error: "conflict", state: server.state }));
    const { result } = setup();
    (toast.error as jest.Mock).mockClear();
    act(() => result.current.patchDraft((d) => ({ ...d, tests: { requirements: [], suggestions: sug } })));
    await act(async () => { await result.current.flush(); });
    expect(result.current.draft.tests?.suggestions).toEqual(sug);
    expect(toast.error).not.toHaveBeenCalled();
  });
  it("adopts them and warns when the tab did not hold them (reload mid-request)", async () => {
    const server = makeResponse({}, { updatedAt: "t-server", draft: { tests: { requirements: [], suggestions: sug } } });
    fetchMock.mockResolvedValueOnce(reply(409, { error: "conflict", state: server.state }));
    const { result } = setup();
    (toast.error as jest.Mock).mockClear();
    act(() => result.current.patchDraft((d) => ({ ...d, app: { url: "https://a.io" } })));
    await act(async () => { await result.current.flush(); });
    expect(result.current.draft.tests?.suggestions).toEqual(sug);
    expect(toast.error).toHaveBeenCalled();
  });
});

describe("useSetupSession step marks on a 409", () => {
  const setupWith = (draft: object, skipped: never[] = []) => {
    const initial = makeResponse({}, { status: "in_progress", updatedAt: "t0", draft, skipped }).state;
    return renderHook(() => useSetupSession(PROJECT_ID, initial, TAB, 10), { wrapper: createWrapper().Wrapper });
  };
  const mark = (result: { current: ReturnType<typeof useSetupSession> }, key: "app" | "alerts", mode: "skip" | "continue") =>
    act(() => {
      const completed = new Set(result.current.draft.completed);
      const skipped = new Set(result.current.skipped);
      if (mode === "skip") { completed.delete(key); skipped.add(key); } else { skipped.delete(key); completed.add(key); }
      result.current.patchDraft((d) => ({ ...d, completed: [...completed] }));
      result.current.patch({ skipped: [...skipped] });
    });

  it("keeps a skip over a server copy that still has the step completed, and never ticks and skips one step", async () => {
    const server = makeResponse({}, { updatedAt: "t-server", draft: { completed: ["app"] }, skipped: [] });
    fetchMock.mockResolvedValueOnce(reply(409, { error: "conflict", state: server.state }));
    fetchMock.mockResolvedValueOnce(reply(200, makeResponse({}, { updatedAt: "t-new" })));
    const { result } = setupWith({ completed: ["app"] });
    mark(result, "app", "skip");
    await act(async () => { await result.current.flush(); });
    expect(result.current.skipped).toEqual(["app"]);
    expect(result.current.draft.completed).toEqual([]);
    const resent = puts()[1];
    expect(resent.skipped).toEqual(["app"]);
    expect(resent.draft.completed).toEqual([]);
  });

  it("keeps a Continue over a server copy that skipped the step, and keeps the server's other marks", async () => {
    const server = makeResponse({}, { updatedAt: "t-server", draft: { completed: ["alerts"] }, skipped: ["app"] });
    fetchMock.mockResolvedValueOnce(reply(409, { error: "conflict", state: server.state }));
    fetchMock.mockResolvedValueOnce(reply(200, makeResponse({}, { updatedAt: "t-new" })));
    const { result } = setupWith({}, ["app"] as never);
    mark(result, "app", "continue");
    await act(async () => { await result.current.flush(); });
    expect(result.current.skipped).toEqual([]);
    expect([...(result.current.draft.completed ?? [])].sort()).toEqual(["alerts", "app"]);
  });

  it("leaves `completed` unset on a legacy draft through a 409", async () => {
    const server = makeResponse({}, { updatedAt: "t-server", draft: {}, skipped: [] });
    fetchMock.mockResolvedValueOnce(reply(409, { error: "conflict", state: server.state }));
    const { result } = setupWith({});
    act(() => result.current.patchDraft((d) => ({ ...d, tests: { requirements: [{ title: "T" }] } })));
    await act(async () => { await result.current.flush(); });
    expect(result.current.draft.completed).toBeUndefined();
  });

  it("lets the server's later un-skip win after this tab's skip was saved", async () => {
    fetchMock.mockResolvedValueOnce(reply(200, makeResponse({}, { updatedAt: "t1" })));
    const server = makeResponse({}, { updatedAt: "t-server", draft: { completed: [] }, skipped: [] });
    fetchMock.mockResolvedValueOnce(reply(409, { error: "conflict", state: server.state }));
    fetchMock.mockResolvedValueOnce(reply(200, makeResponse({}, { updatedAt: "t3" })));
    const { result } = setupWith({ completed: [] });
    mark(result, "app", "skip");
    await act(async () => { await result.current.flush(); });
    act(() => result.current.patchDraft((d) => ({ ...d, tests: { requirements: [{ title: "T" }] } })));
    await act(async () => { await result.current.flush(); });
    expect(result.current.skipped).toEqual([]);
  });

  it("re-saves an explicit empty `completed` when the server copy has none", async () => {
    const server = makeResponse({}, { updatedAt: "t-server", draft: {}, skipped: [] });
    fetchMock.mockResolvedValueOnce(reply(409, { error: "conflict", state: server.state }));
    fetchMock.mockResolvedValueOnce(reply(200, makeResponse({}, { updatedAt: "t-new" })));
    const { result } = setupWith({});
    act(() => result.current.patchDraft((d) => ({ ...d, completed: [] })));
    await act(async () => { await result.current.flush(); });
    expect(puts()[1].draft.completed).toEqual([]);
  });
});

describe("useSetupLock release", () => {
  // SC-443: a page unloading mid-claim left the lock behind, and the reloaded page saw "open in another tab".
  it("releases on pagehide while the first claim is still in flight", async () => {
    fetchMock.mockImplementation((_url: string, init: RequestInit) => (init.method === "POST" ? new Promise(() => {}) : Promise.resolve(reply(204, null))));
    renderHook(() => useSetupLock(PROJECT_ID, true, null, TAB), { wrapper: createWrapper().Wrapper });
    await act(async () => {});
    window.dispatchEvent(new Event("pagehide"));
    const deletes = fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(JSON.parse(deletes[0][1].body)).toEqual({ lockToken: TAB });
  });

  it("releases on pagehide while a Take over claim is still in flight", async () => {
    let posts = 0;
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      if (init.method !== "POST") return Promise.resolve(reply(204, null));
      // The first claim finds another holder; the Take over claim never answers before the page goes.
      return ++posts === 1 ? Promise.resolve(reply(423, { lock: { userId: "u2", userName: "B", lockedAt: new Date().toISOString(), mine: false } })) : new Promise(() => {});
    });
    const { result } = renderHook(() => useSetupLock(PROJECT_ID, true, null, TAB), { wrapper: createWrapper().Wrapper });
    await act(async () => {});
    act(() => void result.current.takeOver());
    window.dispatchEvent(new Event("pagehide"));
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(1);
  });

  it("shows the denied state at once when Take over finds access revoked", async () => {
    let posts = 0;
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      if (init.method !== "POST") return Promise.resolve(reply(204, null));
      return ++posts === 1 ? Promise.resolve(reply(423, { lock: { userId: "u2", userName: "B", lockedAt: new Date().toISOString(), mine: false } })) : Promise.resolve(reply(403, { error: "no" }));
    });
    const { result } = renderHook(() => useSetupLock(PROJECT_ID, true, null, TAB), { wrapper: createWrapper().Wrapper });
    await act(async () => {});
    await act(async () => void (await result.current.takeOver()));
    expect(result.current.denied).toBe(true);
  });

  it("works when the browser blocks sessionStorage", async () => {
    const spy = jest.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new DOMException("blocked", "SecurityError"); });
    fetchMock.mockImplementation(() => Promise.resolve(reply(200, { lock: null })));
    const { result } = renderHook(() => useSetupLock(PROJECT_ID, true, null, TAB), { wrapper: createWrapper().Wrapper });
    await act(async () => {});
    expect(result.current.reclaimWaitSeconds).toBe(0);
    spy.mockRestore();
  });

  it("keeps the lock after Take over when the browser blocks saving the wait", async () => {
    const spy = jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("blocked", "SecurityError"); });
    let posts = 0;
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      if (init.method !== "POST") return Promise.resolve(reply(204, null));
      return ++posts === 1 ? Promise.resolve(reply(423, { lock: { userId: "u2", userName: "B", lockedAt: new Date().toISOString(), mine: false } })) : Promise.resolve(reply(200, { lock: null }));
    });
    const { result } = renderHook(() => useSetupLock(PROJECT_ID, true, null, TAB), { wrapper: createWrapper().Wrapper });
    await act(async () => {});
    let ok: unknown;
    await act(async () => { ok = await result.current.takeOver(); });
    expect(ok).not.toBe(false);
    expect(result.current.holder).toBeNull();
    spy.mockRestore();
  });
});
