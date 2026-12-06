import { fetchSuperAdminUsers, MAX_LISTED_USERS } from "./use-super-admin";

const savedFetch = global.fetch;
afterEach(() => {
  global.fetch = savedFetch;
});

const page = (ids: number[], hasMore: boolean) =>
  ({ ok: true, json: async () => ({ success: true, data: ids.map((id) => ({ id: String(id) })), pagination: { hasMore } }) }) as Response;

it("reads every page, so users beyond the newest 200 are listed", async () => {
  const fetchMock = jest.fn()
    .mockResolvedValueOnce(page(Array.from({ length: 200 }, (_, i) => i), true))
    .mockResolvedValueOnce(page([200, 201], false));
  global.fetch = fetchMock;
  const { users, truncated } = await fetchSuperAdminUsers();
  expect(users).toHaveLength(202);
  expect(truncated).toBe(false);
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    "/api/admin/users?limit=200&offset=0",
    "/api/admin/users?limit=200&offset=200",
  ]);
});

it("fails the whole list when a later page fails", async () => {
  global.fetch = jest.fn()
    .mockResolvedValueOnce(page(Array.from({ length: 200 }, (_, i) => i), true))
    .mockResolvedValueOnce({ ok: false, status: 500 } as Response);
  await expect(fetchSuperAdminUsers()).rejects.toThrow("HTTP 500");
});

const full = (n: number) => Array.from({ length: 200 }, (_, i) => n * 200 + i);

it("is not truncated at exactly 20,000 users: the API says hasMore on the last full page, the probe finds nothing", async () => {
  let call = 0;
  const fetchMock = jest.fn(async (url: string) => (url.includes("limit=1&") ? page([], false) : page(full(call++), true)));
  global.fetch = fetchMock as unknown as typeof fetch;
  const { users, truncated } = await fetchSuperAdminUsers();
  expect(users).toHaveLength(20_000);
  expect(truncated).toBe(false);
  expect(fetchMock).toHaveBeenLastCalledWith(`/api/admin/users?limit=1&offset=${MAX_LISTED_USERS}`);
});

it("is truncated when the probe past 20,000 finds another user", async () => {
  let call = 0;
  global.fetch = jest.fn(async (url: string) => (url.includes("limit=1&") ? page([20_000], false) : page(full(call++), true))) as unknown as typeof fetch;
  const { users, truncated } = await fetchSuperAdminUsers();
  expect(users).toHaveLength(20_000);
  expect(truncated).toBe(true);
});

it("keeps a user once when a sign-up shifts the next page", async () => {
  global.fetch = jest.fn()
    .mockResolvedValueOnce(page(Array.from({ length: 200 }, (_, i) => i), true))
    .mockResolvedValueOnce(page([199, 200], false));
  expect((await fetchSuperAdminUsers()).users).toHaveLength(201);
});
