import { api, ApiError, ConnectionError, unclear } from "@/lib/api";
import { endSession, getSession, setPreferences, startSession } from "@/lib/session";

const fetchMock = globalThis.fetch as unknown as jest.Mock;
const session = { cookie: { name: "session_token", value: "abc" }, deviceId: "device" };
const answer = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });

beforeEach(async () => {
  fetchMock.mockReset();
  await endSession();
  startSession(session);
});

it("sends the session, the project and the origin to our own server only", async () => {
  setPreferences({ projectId: "p1" });
  fetchMock.mockResolvedValue(answer(200, { fine: true }));
  await api("/api/x", { method: "POST", body: { a: 1 } });
  const [url, options] = fetchMock.mock.calls[0];
  expect(url).toBe("https://app.supercheck.io/api/x");
  expect(options).toMatchObject({ method: "POST", credentials: "omit", redirect: "error", body: '{"a":1}' });
  expect(options.headers).toMatchObject({ Cookie: "session_token=abc", Origin: "https://app.supercheck.io", "x-project-id": "p1" });
  await api("/api/x", { projectId: "p2" });
  expect(fetchMock.mock.calls[1][1].headers["x-project-id"]).toBe("p2");
});

it("keeps the session with its own server, and out of a request to any other", async () => {
  setPreferences({ projectId: "p1" });
  const own = { ...session, server: "https://sc.example.com" };
  startSession(own);
  fetchMock.mockResolvedValue(answer(200, { fine: true }));
  await api("/api/x");
  expect(fetchMock.mock.calls[0][0]).toBe("https://sc.example.com/api/x");
  expect(fetchMock.mock.calls[0][1].headers).toMatchObject({ Cookie: "session_token=abc", Origin: "https://sc.example.com" });

  fetchMock.mockResolvedValue(answer(401, {}));
  await expect(api("/api/x", { server: "https://other.example.com" })).rejects.toBeInstanceOf(ApiError);
  const [url, options] = fetchMock.mock.calls[1];
  expect(url).toBe("https://other.example.com/api/x");
  expect(options).toMatchObject({ redirect: "error", headers: { Origin: "https://other.example.com" } });
  expect(options.headers).not.toHaveProperty("Cookie");
  expect(options.headers).not.toHaveProperty("x-project-id");
  // Nor can its answer end the session.
  expect(getSession()).toEqual(own);
});

it("tells a refusal from a lost connection", async () => {
  fetchMock.mockResolvedValueOnce(answer(409, { error: "Resume it first.", code: "PAUSED" }));
  await expect(api("/api/x")).rejects.toMatchObject({ message: "Resume it first.", status: 409, code: "PAUSED" });
  fetchMock.mockResolvedValueOnce({ ok: false, status: 502, text: async () => "<html>Bad gateway</html>" });
  await expect(api("/api/x")).rejects.toBeInstanceOf(ApiError);
  fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: async () => Promise.reject(new Error("connection lost")) });
  await expect(api("/api/x")).rejects.toBeInstanceOf(ConnectionError);
  fetchMock.mockRejectedValueOnce(new TypeError("Network request failed"));
  await expect(api("/api/x")).rejects.toMatchObject({ slow: false, message: "No connection. Check your network and try again." });
  expect(getSession()).toEqual(session);
});

it("never shows a code of the server as its words", async () => {
  fetchMock.mockResolvedValueOnce(answer(400, { error: "invalid_grant" }));
  await expect(api("/api/mobile/auth/token")).rejects.toMatchObject({ status: 400, message: "Something went wrong. Try again." });
  fetchMock.mockResolvedValueOnce(answer(429, { error: "rate_limited" }));
  await expect(api("/api/mobile/auth/token")).rejects.toMatchObject({ status: 429, message: "Too many requests. Wait a moment." });
});

it("says one neutral line when the plan does not allow it, never the server's own words", async () => {
  const message = "Your plan doesn't include this. An owner can change it on the web.";
  fetchMock.mockResolvedValueOnce(answer(402, { error: "Active subscription required. Visit /billing to subscribe to Plus or Pro.", code: "subscription_required" }));
  await expect(api("/api/x")).rejects.toMatchObject({ message, status: 402, code: "subscription_required" });
  fetchMock.mockResolvedValueOnce(answer(403, { error: "Monitor limit reached. Please upgrade to add more.", code: "plan_limit" }));
  await expect(api("/api/x")).rejects.toMatchObject({ message, status: 403 });
  fetchMock.mockResolvedValueOnce(answer(403, { error: "You may not do this." }));
  await expect(api("/api/x")).rejects.toMatchObject({ message: "You may not do this." });
});

it("signs out when the server no longer accepts the session, but not a session started since", async () => {
  fetchMock.mockResolvedValueOnce(answer(401, { error: "Authentication required" }));
  await expect(api("/api/x")).rejects.toMatchObject({ status: 401 });
  expect(getSession()).toBeNull();

  startSession(session);
  const newer = { ...session, deviceId: "second" };
  fetchMock.mockImplementationOnce(async () => {
    startSession(newer);
    return answer(401, {});
  });
  await expect(api("/api/x")).rejects.toMatchObject({ status: 401 });
  expect(getSession()).toEqual(newer);
});

it("gives up on a server that does not answer, or stops halfway", async () => {
  jest.useFakeTimers();
  const never = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
  fetchMock.mockImplementationOnce((_url, { signal }) => never(signal));
  fetchMock.mockImplementationOnce(async (_url, { signal }) => ({ ok: true, status: 200, text: () => never(signal) }));
  for (let attempt = 0; attempt < 2; attempt++) {
    const request = expect(api("/api/x")).rejects.toMatchObject({ slow: true, message: "Supercheck is taking too long to answer. Try again." });
    await jest.advanceTimersByTimeAsync(20_000);
    await request;
  }
  jest.useRealTimers();
});

it("knows after which answers a change may have been made all the same", () => {
  expect([new ConnectionError(), new ApiError("", 502), new ApiError("", 200)].every(unclear)).toBe(true);
  expect([new ApiError("", 409), new ApiError("", 404), new Error("No project"), null].some(unclear)).toBe(false);
});
