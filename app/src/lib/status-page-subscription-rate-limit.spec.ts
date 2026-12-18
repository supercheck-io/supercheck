/** @jest-environment node */
jest.mock("./queue", () => ({ getRedisConnection: jest.fn() }));
import { getRedisConnection } from "./queue";
import { allowStatusPageSubscription } from "./status-page-subscription-rate-limit";
it("uses both client/page and whole-page limits without storing the client IP", async () => {
  const evalMock = jest.fn(async () => 1);
  (getRedisConnection as jest.Mock).mockResolvedValue({ eval: evalMock });
  expect(await allowStatusPageSubscription("203.0.113.5", "page")).toBe(true);
  expect(evalMock.mock.calls[0].join(" ")).not.toContain("203.0.113.5");
});
it("fails closed when Redis is unavailable or the limit is reached", async () => {
  (getRedisConnection as jest.Mock).mockRejectedValue(new Error("offline"));
  expect(await allowStatusPageSubscription("203.0.113.5", "page")).toBe(false);
  (getRedisConnection as jest.Mock).mockResolvedValue({ eval: async () => 0 });
  expect(await allowStatusPageSubscription("203.0.113.5", "page")).toBe(false);
});
it("gives visitors with an unknown IP a roomy shared bucket and the page a higher ceiling", async () => {
  const evalMock = jest.fn(async () => 1);
  (getRedisConnection as jest.Mock).mockResolvedValue({ eval: evalMock });
  await allowStatusPageSubscription("203.0.113.5", "page");
  await allowStatusPageSubscription("unknown", "page");
  // eval(script, numKeys, key1, key2, now, member, clientLimit, pageLimit)
  expect(evalMock.mock.calls[0].slice(-2)).toEqual([5, 300]);
  expect(evalMock.mock.calls[1].slice(-2)).toEqual([100, 300]);
});
it("keys a page UUID case-insensitively so changing its casing does not bypass the caps", async () => {
  const evalMock = jest.fn(async () => 1);
  (getRedisConnection as jest.Mock).mockResolvedValue({ eval: evalMock });
  const id = "ABCDEF00-0000-4000-8000-000000000001";
  await allowStatusPageSubscription("203.0.113.5", id);
  await allowStatusPageSubscription("203.0.113.5", id.toLowerCase());
  expect(evalMock.mock.calls[0].slice(2, 4)).toEqual(evalMock.mock.calls[1].slice(2, 4));
});
