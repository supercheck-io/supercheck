import { act, renderHook } from "@testing-library/react";

import { useSetupLock } from "./use-setup-lock";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const TAB = "00000000-0000-4000-8000-0000000000aa";
const fetchMock = jest.fn();
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });

beforeEach(() => {
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
});

describe("useSetupLock release", () => {
  // A page unloading mid-claim left the lock behind, and the reloaded page saw "open in another tab".
  it("releases on pagehide while the first claim is still in flight", async () => {
    fetchMock.mockImplementation((_url: string, init: RequestInit) => (init.method === "POST" ? new Promise(() => {}) : Promise.resolve(reply(204, null))));
    renderHook(() => useSetupLock(PROJECT_ID, true, null, TAB));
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
    const { result } = renderHook(() => useSetupLock(PROJECT_ID, true, null, TAB));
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
    const { result } = renderHook(() => useSetupLock(PROJECT_ID, true, null, TAB));
    await act(async () => {});
    await act(async () => void (await result.current.takeOver()));
    expect(result.current.denied).toBe(true);
  });

  it("works when the browser blocks sessionStorage", async () => {
    const spy = jest.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new DOMException("blocked", "SecurityError"); });
    fetchMock.mockImplementation(() => Promise.resolve(reply(200, { lock: null })));
    const { result } = renderHook(() => useSetupLock(PROJECT_ID, true, null, TAB));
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
    const { result } = renderHook(() => useSetupLock(PROJECT_ID, true, null, TAB));
    await act(async () => {});
    let ok: unknown;
    await act(async () => { ok = await result.current.takeOver(); });
    expect(ok).not.toBe(false);
    expect(result.current.holder).toBeNull();
    spy.mockRestore();
  });
});
