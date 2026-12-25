/** @jest-environment node */
const mockUnsubscribe = jest.fn();
jest.mock("@/actions/unsubscribe-from-nudges", () => ({ unsubscribeFromNudges: (token: string) => mockUnsubscribe(token) }));
import * as route from "./route";

const token = `01890f3e-1b2c-7d3e-8f4a-5b6c7d8e9f00.${"a".repeat(43)}`;
const post = (body: string, value = token) =>
  route.POST(new Request("https://app.test.io", { method: "POST", body, headers: { "Content-Type": "application/x-www-form-urlencoded" } }), {
    params: Promise.resolve({ token: value }),
  });

beforeEach(() => {
  jest.clearAllMocks();
  mockUnsubscribe.mockResolvedValue({ success: true });
});

it("has no GET, so opening the link cannot opt out", () => {
  expect(route).not.toHaveProperty("GET");
});

it("opts out on a one-click POST", async () => {
  expect((await post("List-Unsubscribe=One-Click")).status).toBe(200);
  expect(mockUnsubscribe).toHaveBeenCalledWith(token);
});

it("refuses other bodies and malformed tokens without opting out", async () => {
  expect((await post("a=b")).status).toBe(400);
  expect((await post("List-Unsubscribe=One-Click", "nope")).status).toBe(400);
  expect(mockUnsubscribe).not.toHaveBeenCalled();
});

it("asks a mailbox provider to retry when rate limited", async () => {
  mockUnsubscribe.mockResolvedValue({ success: false, rateLimited: true, retryAfter: 600 });
  const response = await post("List-Unsubscribe=One-Click");
  expect(response.status).toBe(429);
  expect(response.headers.get("Retry-After")).toBe("600");
});

it("asks for a retry on a temporary failure, and not for a forged token", async () => {
  mockUnsubscribe.mockResolvedValueOnce({ success: false, unavailable: true }).mockResolvedValueOnce({ success: false });
  expect((await post("List-Unsubscribe=One-Click")).status).toBe(503);
  expect((await post("List-Unsubscribe=One-Click")).status).toBe(400);
});
