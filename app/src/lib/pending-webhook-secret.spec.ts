/** @jest-environment node */
const mockReturning = jest.fn();
const mockSet = jest.fn((_v: unknown) => ({ where: () => ({ returning: () => mockReturning() }) }));
const mockFindFirst = jest.fn();
jest.mock("@/utils/db", () => ({
  db: { update: () => ({ set: (v: unknown) => mockSet(v) }), query: { statusPageSubscribers: { findFirst: () => mockFindFirst() } } },
}));
import { encryptWebhookSecret, resolveWebhookSecret } from "./subscriber-tokens";
import { ensurePendingWebhookSecret } from "./pending-webhook-secret";

beforeEach(() => jest.clearAllMocks());

it("reuses the stored secret without writing", async () => {
  await expect(ensurePendingWebhookSecret({ id: "s1", webhookSecretEncrypted: encryptWebhookSecret("stored") })).resolves.toBe("stored");
  expect(mockSet).not.toHaveBeenCalled();
});
it("saves a new secret before returning it when none is stored", async () => {
  mockReturning.mockResolvedValue([{ id: "s1" }]);
  const secret = await ensurePendingWebhookSecret({ id: "s1", webhookSecretEncrypted: null });
  expect(secret).toMatch(/^[a-f0-9]{64}$/);
  const [values] = (mockSet.mock.calls as unknown as [{ webhookSecretEncrypted: string }][])[0];
  expect(resolveWebhookSecret(values)).toBe(secret);
});
it("replaces an unreadable secret and logs only the subscriber id", async () => {
  mockReturning.mockResolvedValue([{ id: "s1" }]);
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  await expect(ensurePendingWebhookSecret({ id: "s1", webhookSecretEncrypted: "not-ciphertext" })).resolves.toMatch(/^[a-f0-9]{64}$/);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("s1"));
  expect(JSON.stringify(warn.mock.calls)).not.toContain("not-ciphertext");
  warn.mockRestore();
});
it("uses the winner's secret when a concurrent retry saved first", async () => {
  mockReturning.mockResolvedValue([]);
  mockFindFirst.mockResolvedValue({ webhookSecretEncrypted: encryptWebhookSecret("winner") });
  await expect(ensurePendingWebhookSecret({ id: "s1", webhookSecretEncrypted: null })).resolves.toBe("winner");
});
