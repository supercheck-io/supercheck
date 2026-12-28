/** @jest-environment node */

jest.mock("@/lib/mobile/device", () => ({ requireMobileDevice: jest.fn() }));
jest.mock("@/lib/mobile/push-deliver", () => ({ sendTestPush: jest.fn() }));
jest.mock("@/lib/mobile/push-queue", () => ({ scheduleReceiptCheck: jest.fn() }));
jest.mock("@/lib/security/same-origin", () => ({ requireSessionSameOrigin: jest.fn() }));
jest.mock("@/lib/session-security", () => ({ checkAdminRateLimit: jest.fn() }));

import { requireMobileDevice } from "@/lib/mobile/device";
import { sendTestPush } from "@/lib/mobile/push-deliver";
import { scheduleReceiptCheck } from "@/lib/mobile/push-queue";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { checkAdminRateLimit } from "@/lib/session-security";
import { POST } from "./route";

const device = { id: "d1", pushToken: "ExponentPushToken[abc]" };
const ticket = { ticketId: "t1", deviceId: "d1", tokenHash: "h" };
const post = (body?: unknown) =>
  POST(new Request("http://localhost/api/mobile/device/test", {
    method: "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  }));

beforeEach(() => {
  jest.clearAllMocks();
  (requireSessionSameOrigin as jest.Mock).mockReturnValue(null);
  (requireMobileDevice as jest.Mock).mockResolvedValue({ user: { id: "u1" }, device });
  (checkAdminRateLimit as jest.Mock).mockResolvedValue({ allowed: true });
  (sendTestPush as jest.Mock).mockResolvedValue(ticket);
  (scheduleReceiptCheck as jest.Mock).mockResolvedValue(undefined);
});

it.each([
  ["{ alarm: true }", { alarm: true }, true],
  ["no body", undefined, false],
  ["a non-boolean alarm", { alarm: "yes" }, false],
] as const)("sends the test push with alarm %s for %p", async (_name, body, alarm) => {
  const response = await post(body);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ success: true });
  expect(sendTestPush).toHaveBeenCalledWith({ ...device }, expect.any(Date), alarm);
  expect(scheduleReceiptCheck).toHaveBeenCalledWith([ticket]);
});
