import { checkServer, serverAddress, serverName } from "@/lib/server";

const fetchMock = globalThis.fetch as unknown as jest.Mock;
const answer = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
const hosting = { selfHosted: true, cloudHosted: false };

it("reads the server from what people type or paste", () => {
  for (const text of ["sc.example.com", " https://sc.example.com/ ", "https://SC.example.com/sign-in?next=%2F", "HTTPS://sc.example.com"]) expect(serverAddress(text, false)).toBe("https://sc.example.com");
  expect(serverAddress("sc.example.com:8443", false)).toBe("https://sc.example.com:8443");
  expect(serverAddress("http://192.168.1.10:3000", true)).toBe("http://192.168.1.10:3000");
});

it("takes only https in a store build, and no other kind of address at all", () => {
  expect(() => serverAddress("http://sc.example.com", false)).toThrow("must start with https://");
  for (const text of ["", "https://", "not an address", "ftp://sc.example.com", "javascript:alert(1)", "https://me:secret@sc.example.com"]) expect(() => serverAddress(text, true)).toThrow("Enter an address like");
});

it("names the server", () => {
  expect(serverName("https://app.supercheck.io")).toBe("Supercheck Cloud");
  expect(serverName("https://sc.example.com:8443")).toBe("sc.example.com:8443");
});

it("accepts a Supercheck server that allows the app", async () => {
  fetchMock.mockReset().mockResolvedValue(answer(200, { hosting, mobileApp: { enabled: true } }));
  await expect(checkServer("https://sc.example.com")).resolves.toBeUndefined();
  expect(fetchMock.mock.calls[0][0]).toBe("https://sc.example.com/api/config/app");
});

it.each([
  ["does not answer, redirects or has a bad certificate", () => Promise.reject(new TypeError("Network request failed")), "Can't reach sc.example.com"],
  ["is behind a proxy that cannot reach it", async () => answer(502, "<html>Bad gateway</html>"), "Can't reach sc.example.com"],
  ["is another website", async () => answer(200, "<html>Hello</html>"), "not a Supercheck server"],
  ["is another website without the page", async () => answer(404, "Not found"), "not a Supercheck server"],
  ["is another product with the same path", async () => answer(200, { theme: "dark" }), "not a Supercheck server"],
  ["has the app turned off", async () => answer(200, { hosting, mobileApp: { enabled: false } }), "turned off on sc.example.com"],
  ["is older than the setting", async () => answer(200, { hosting }), "too old for this app"],
])("says so when the server %s", async (_, respond, message) => {
  fetchMock.mockReset().mockImplementation(respond);
  await expect(checkServer("https://sc.example.com")).rejects.toThrow(message);
});
