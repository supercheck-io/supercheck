/** @jest-environment node */
import { encryptWebhookSecret, pendingWebhookSecret } from "./subscriber-tokens";

it("reuses the stored secret", () => {
  expect(pendingWebhookSecret({ id: "s1", webhookSecretEncrypted: encryptWebhookSecret("stored") })).toBe("stored");
});
it("mints a new secret when none is stored", () => {
  expect(pendingWebhookSecret({ webhookSecretEncrypted: null })).toMatch(/^[a-f0-9]{64}$/);
});
it("mints a new secret and logs only the subscriber id when the stored one is unreadable", () => {
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  expect(pendingWebhookSecret({ id: "s1", webhookSecretEncrypted: "not-ciphertext" })).toMatch(/^[a-f0-9]{64}$/);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("s1"));
  expect(JSON.stringify(warn.mock.calls)).not.toContain("not-ciphertext");
  warn.mockRestore();
});
