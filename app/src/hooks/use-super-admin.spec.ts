import { fetchSuperAdminUsers } from "./use-super-admin";

const page = (ids: number[], hasMore: boolean) =>
  ({ ok: true, json: async () => ({ success: true, data: ids.map((id) => ({ id: String(id) })), pagination: { hasMore } }) }) as Response;

it("reads every page, so users beyond the newest 200 are listed", async () => {
  const fetchMock = jest.fn()
    .mockResolvedValueOnce(page(Array.from({ length: 200 }, (_, i) => i), true))
    .mockResolvedValueOnce(page([200, 201], false));
  global.fetch = fetchMock;
  const users = await fetchSuperAdminUsers();
  expect(users).toHaveLength(202);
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
