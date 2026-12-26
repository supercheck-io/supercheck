/** @jest-environment node */
import { getPushReceipts, sendPushMessages, type PushMessage } from "./push-client";
import { scheduleReceiptCheck } from "./push-queue";
import { DEADLINE_MS } from "@/lib/security/redis-deadline";

const mockAdd = jest.fn(() => new Promise(() => {}));
jest.mock("bullmq", () => ({ ...jest.requireActual("bullmq"), Queue: jest.fn(() => ({ on: jest.fn(), add: mockAdd })) }));
jest.mock("@/lib/queue", () => ({
  getRedisConnection: jest.fn(async () => ({ status: "ready" })),
  queueLogger: jest.requireActual("@/lib/logger/index").createLogger({ module: "queue-client" }),
}));

const fetchMock = jest.fn();
const reply = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });
const message = (n: number) => ({ to: `ExponentPushToken[${n}]`, title: "t", body: "b" }) as PushMessage;

beforeEach(() => {
  global.fetch = fetchMock.mockReset();
  delete process.env.EXPO_ACCESS_TOKEN;
});

it("sends 100 messages per request and keeps the tickets in order", async () => {
  fetchMock.mockImplementation(async (_url, init: { body: string }) =>
    reply({ data: (JSON.parse(init.body) as PushMessage[]).map(({ to }) => (to === "ExponentPushToken[120]" ? { status: "error", details: { error: "DeviceNotRegistered" } } : { status: "ok", id: to })) }));
  const tickets = await sendPushMessages(Array.from({ length: 150 }, (_, n) => message(n)));
  expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).length)).toEqual([100, 50]);
  expect(tickets[119]).toEqual({ ok: true, id: "ExponentPushToken[119]" });
  expect(tickets[120]).toEqual({ ok: false, code: "DeviceNotRegistered", gone: true });
});

it("keeps the tickets it has when a later request fails, so nobody already reached is alerted again", async () => {
  fetchMock.mockResolvedValueOnce(reply({ data: Array.from({ length: 100 }, (_, n) => ({ status: "ok", id: `t${n}` })) }));
  fetchMock.mockRejectedValueOnce(new Error("offline"));
  const tickets = await sendPushMessages(Array.from({ length: 150 }, (_, n) => message(n)));
  expect(tickets[99]).toEqual({ ok: true, id: "t99" });
  expect(tickets.slice(100)).toEqual(Array(50).fill({ ok: false, code: "Unreachable", gone: false }));
});

it("signs requests only when an access token is set", async () => {
  fetchMock.mockResolvedValue(reply({ data: [{ status: "ok", id: "1" }] }));
  await sendPushMessages([message(1)]);
  process.env.EXPO_ACCESS_TOKEN = "secret";
  await sendPushMessages([message(1)]);
  expect(fetchMock.mock.calls.map(([, init]) => init.headers.Authorization)).toEqual([undefined, "Bearer secret"]);
});

it("reports a refused request by its code, never with a push token", async () => {
  fetchMock.mockResolvedValue(reply({ errors: [{ code: "TOO_MANY_REQUESTS", message: "ExponentPushToken[1] is too fast" }] }, 429));
  await expect(sendPushMessages([message(1)])).rejects.toThrow(/^Expo push send failed: TOO_MANY_REQUESTS$/);
  fetchMock.mockResolvedValue({ ok: false, status: 502, json: async () => { throw new Error("html"); } });
  await expect(sendPushMessages([message(1)])).rejects.toThrow("Expo push send failed: 502");
});

it("leaves out tickets that have no receipt yet", async () => {
  fetchMock.mockResolvedValue(reply({ data: { a: { status: "ok" }, b: { status: "error", details: { error: "MessageRateExceeded" } } } }));
  expect([...(await getPushReceipts(["a", "b", "c"]))]).toEqual([["a", { ok: true }], ["b", { ok: false, code: "MessageRateExceeded", gone: false }]]);
});

it("finishes scheduling a receipt check even when the queue does not answer", async () => {
  jest.useFakeTimers();
  try {
    const settled = jest.fn();
    void scheduleReceiptCheck([{ ticketId: "a", deviceId: "phone", tokenHash: "hash" }]).then(settled);
    await jest.advanceTimersByTimeAsync(DEADLINE_MS);
    expect(mockAdd).toHaveBeenCalledWith("receipts", expect.anything(), expect.anything());
    expect(settled).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});
