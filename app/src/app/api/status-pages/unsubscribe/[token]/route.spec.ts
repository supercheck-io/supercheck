/** @jest-environment node */
jest.mock("@/actions/unsubscribe-from-status-page", () => ({
  unsubscribeFromStatusPage: jest.fn(),
}));
import { unsubscribeFromStatusPage } from "@/actions/unsubscribe-from-status-page";
import { GET, POST } from "./route";

const token = `11111111-1111-4111-8111-111111111111.${"a".repeat(43)}`;
const call = (body: BodyInit | null, headers: Record<string, string>) =>
  POST(new Request("http://localhost/x", { method: "POST", body, headers }), {
    params: Promise.resolve({ token }),
  });

describe("one-click unsubscribe (RFC 8058)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (unsubscribeFromStatusPage as jest.Mock).mockResolvedValue({ success: true });
  });

  it("accepts the urlencoded form, including a trailing newline", async () => {
    const res = await call("List-Unsubscribe=One-Click\r\n", {
      "content-type": "application/x-www-form-urlencoded",
    });
    expect(res.status).toBe(200);
    expect(unsubscribeFromStatusPage).toHaveBeenCalledWith(token);
  });

  it("accepts a multipart form", async () => {
    const form = new FormData();
    form.set("List-Unsubscribe", "One-Click");
    expect((await call(form, {})).status).toBe(200);
  });

  it("answers 429 with Retry-After when rate limited, so the mailbox provider retries", async () => {
    (unsubscribeFromStatusPage as jest.Mock).mockResolvedValue({ success: false, rateLimited: true, retryAfter: 600 });
    const res = await call("List-Unsubscribe=One-Click", {
      "content-type": "application/x-www-form-urlencoded",
    });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("600");
  });

  it("rejects other bodies without unsubscribing", async () => {
    const res = await call("List-Unsubscribe=Nope", {
      "content-type": "application/x-www-form-urlencoded",
    });
    expect(res.status).toBe(400);
    expect(unsubscribeFromStatusPage).not.toHaveBeenCalled();
  });
});

describe("the same link opened in a browser", () => {
  const open = (value: string) => GET(new Request("http://localhost/x"), { params: Promise.resolve({ token: value }) });

  it("shows the unsubscribe page and changes nothing by itself", async () => {
    jest.clearAllMocks();
    const res = await open(token);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/status/unsubscribe/${token}`);
    expect(unsubscribeFromStatusPage).not.toHaveBeenCalled();
  });

  it("refuses a value that is not a token", async () => {
    const res = await open("//evil.example");
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });
});
