/** @jest-environment node */
import { NextRequest } from "next/server";
import { PUT } from "./route";
import { encryptNotificationProviderConfig } from "@/lib/notification-providers/crypto";
const id = "019a0000-0000-7000-8000-000000000001";
const mockSet = jest.fn();
const mockSelect = jest.fn();
const mockUpdate = jest.fn();
jest.mock("@/utils/db", () => ({ db: { select: (...args: unknown[]) => mockSelect(...args), update: (...args: unknown[]) => mockUpdate(...args) } }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: async () => ({ userId: id, organizationId: id, project: { id } }), isAuthError: () => false,
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));
const mockAudit = jest.fn();
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: (...a: unknown[]) => mockAudit(...a) }));
const mockDecrypt = jest.fn((config: unknown) => config);
jest.mock("@/lib/notification-providers/crypto", () => ({
  decryptNotificationProviderConfig: (config: unknown) => mockDecrypt(config),
  encryptNotificationProviderConfig: jest.fn((config: unknown) => config),
  mergeNotificationProviderConfig: jest.fn(),
  sanitizeConfigForClient: (configType: unknown, config: unknown) => ({ sanitizedConfig: config, maskedFields: [] }),
}));

it("synchronizes config.name on a name-only update without replacing credentials", async () => {
  const config = { name: "Old name", webhookUrl: "https://example.com/private-secret" };
  mockSelect.mockReturnValue({ from: jest.fn().mockReturnThis(), where: jest.fn().mockResolvedValue([{ id, name: "Old name", type: "discord", createdByUserId: id, config }]) });
  mockUpdate.mockReturnValue({ set: mockSet.mockReturnThis(), where: jest.fn().mockReturnThis(), returning: jest.fn(async () => [{ id, name: "New name", type: "discord", config: { ...config, name: "New name" } }]) });
  const response = await PUT(new NextRequest(`https://example.com/api/notification-providers/${id}`, { method: "PUT", body: JSON.stringify({ name: "New name" }) }), { params: Promise.resolve({ id }) });
  expect(response.status).toBe(200);
  expect(encryptNotificationProviderConfig).toHaveBeenCalledWith({ ...config, name: "New name" }, id);
  expect(mockSet.mock.calls[0][0].name).toBe("New name");
  expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({
    action: "notification_provider_updated", resource: "notification_provider", resourceId: id,
    metadata: expect.objectContaining({ providerName: "New name", providerType: "discord" }),
  }));
  expect(JSON.stringify(mockAudit.mock.calls)).not.toContain("private-secret");
});

it("disables a provider whose stored config no longer decrypts", async () => {
  mockAudit.mockClear();
  mockDecrypt.mockImplementation(() => { throw new Error("bad key"); });
  mockSet.mockClear();
  mockSelect.mockReturnValue({ from: jest.fn().mockReturnThis(), where: jest.fn().mockResolvedValue([{ id, name: "Ops", type: "discord", createdByUserId: id, config: "garbled" }]) });
  mockUpdate.mockReturnValue({ set: mockSet.mockReturnThis(), where: jest.fn().mockReturnThis(), returning: jest.fn(async () => [{ id, name: "Ops", type: "discord", isEnabled: false, config: "garbled" }]) });
  const response = await PUT(new NextRequest(`https://example.com/api/notification-providers/${id}`, { method: "PUT", body: JSON.stringify({ name: "Ops", isEnabled: false }) }), { params: Promise.resolve({ id }) });
  expect(response.status).toBe(200);
  expect(mockSet.mock.calls[0][0]).toMatchObject({ isEnabled: false });
  expect(mockSet.mock.calls[0][0]).not.toHaveProperty("config");
  expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "notification_provider_updated" }));
  mockDecrypt.mockImplementation((config: unknown) => config);
});

it("returns 400 with the merge's message when stored headers would follow the channel to a new host", async () => {
  const { mergeNotificationProviderConfig } = jest.requireMock("@/lib/notification-providers/crypto");
  mergeNotificationProviderConfig.mockImplementationOnce(() => { throw new Error("Enter the webhook headers again, or {} for none"); });
  mockUpdate.mockClear();
  const config = { name: "Hook", url: "https://a.example.com/x", headers: { Authorization: "Bearer s" } };
  mockSelect.mockReturnValue({ from: jest.fn().mockReturnThis(), where: jest.fn().mockResolvedValue([{ id, name: "Hook", type: "webhook", createdByUserId: id, config }]) });
  const response = await PUT(new NextRequest(`https://example.com/api/notification-providers/${id}`, { method: "PUT", body: JSON.stringify({ name: "Hook", type: "webhook", config: { name: "Hook", url: "https://b.example.com/y" } }) }), { params: Promise.resolve({ id }) });
  expect(response.status).toBe(400);
  expect((await response.json()).error).toMatch(/Enter the webhook headers again/);
  expect(mockUpdate).not.toHaveBeenCalled();
});

it.each([
  ["a rename", { name: "New name" }],
  ["a full save", { name: "Hook", type: "webhook", config: { name: "Hook", url: "https://a.example.com/x" } }],
])("answers 404 when the channel is deleted during %s", async (_name, body) => {
  const { mergeNotificationProviderConfig } = jest.requireMock("@/lib/notification-providers/crypto");
  const config = { name: "Hook", url: "https://a.example.com/x" };
  mergeNotificationProviderConfig.mockReturnValue(config);
  mockAudit.mockClear();
  mockSelect.mockReturnValue({ from: jest.fn().mockReturnThis(), where: jest.fn().mockResolvedValue([{ id, name: "Hook", type: "webhook", createdByUserId: id, config }]) });
  mockUpdate.mockReturnValue({ set: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), returning: jest.fn(async () => []) });
  const response = await PUT(new NextRequest(`https://example.com/api/notification-providers/${id}`, { method: "PUT", body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: "Notification provider not found" });
  expect(mockAudit).not.toHaveBeenCalled();
});

it("accepts its own answer sent back, with the dates as text", async () => {
  const config = { name: "Ops", webhookUrl: "https://example.com/x" };
  mockSelect.mockReturnValue({ from: jest.fn().mockReturnThis(), where: jest.fn().mockResolvedValue([{ id, name: "Ops", type: "discord", createdByUserId: id, config }]) });
  mockUpdate.mockReturnValue({ set: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), returning: jest.fn(async () => [{ id, name: "Ops", type: "discord", config }]) });
  const body = JSON.stringify({ name: "Ops", type: "discord", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-02T00:00:00.000Z" });
  const response = await PUT(new NextRequest(`https://example.com/api/notification-providers/${id}`, { method: "PUT", body }), { params: Promise.resolve({ id }) });
  expect(response.status).toBe(200);
});
