import { fetchSuperAdminUsers } from "./use-super-admin";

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

it("stops at a page cap when the server keeps answering with a full page", async () => {
  const fetchMock = jest.fn(async () => page(Array.from({ length: 200 }, (_, i) => i), true));
  global.fetch = fetchMock;
  const { users, truncated } = await fetchSuperAdminUsers();
  expect(fetchMock).toHaveBeenCalledTimes(100);
  expect(truncated).toBe(true);
  expect(users).toHaveLength(200); // the same page every time: each user once
});

it("keeps a user once when a sign-up shifts the next page", async () => {
  global.fetch = jest.fn()
    .mockResolvedValueOnce(page(Array.from({ length: 200 }, (_, i) => i), true))
    .mockResolvedValueOnce(page([199, 200], false));
  expect((await fetchSuperAdminUsers()).users).toHaveLength(201);
});

it("is not truncated when the last page is exactly full and the server has no more", async () => {
  let call = 0;
  global.fetch = jest.fn(async () => page(Array.from({ length: 200 }, (_, i) => call * 200 + i), ++call < 100));
  const { users, truncated } = await fetchSuperAdminUsers();
  expect(users).toHaveLength(20_000);
  expect(truncated).toBe(false);
});
