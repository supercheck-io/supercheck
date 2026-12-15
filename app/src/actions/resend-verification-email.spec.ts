jest.mock("@/utils/db", () => ({ db: {
  query: { statusPageSubscribers: { findFirst: jest.fn() }, statusPages: { findFirst: jest.fn() } },
  update: jest.fn(),
} }));
jest.mock("@/lib/project-context", () => ({ requireProjectContext: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => ({ requirePermissions: jest.fn() }));
const mockSendEmail = jest.fn(async (_o?: unknown): Promise<{ success: boolean; skipped?: boolean }> => ({ success: true }));
jest.mock("@/lib/email-service", () => ({ EmailService: { getInstance: () => ({ sendEmail: mockSendEmail }) } }));
jest.mock("@/lib/email-renderer", () => ({ renderStatusPageVerificationEmail: jest.fn(async () => ({ subject: "s", text: "t", html: "h" })) }));
jest.mock("@/emails/base-layout", () => ({ emailAppUrl: () => "https://app.test" }));
jest.mock("@/lib/incident-notifications/status-page-email-logo", () => ({ statusPageEmailLogoUrl: () => undefined }));
import { db } from "@/utils/db";
import { requireProjectContext } from "@/lib/project-context";
import { resendVerificationEmail } from "./get-status-page-subscribers";

const id = "550e8400-e29b-41d4-a716-446655440000";
const old = new Date(Date.now() - 3_600_000);

beforeEach(() => {
  jest.clearAllMocks();
  (requireProjectContext as jest.Mock).mockResolvedValue({ organizationId: "org", project: { id: "p" } });
  (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue({ id: "page" });
});

it.each([
  ["an unsubscribed (purged) address", { mode: "email", email: "a@example.com", purgeAt: new Date() }],
  ["a webhook subscriber", { mode: "webhook", email: null, purgeAt: null }],
])("does not send a verification email to %s", async (_n, row) => {
  (db.query.statusPageSubscribers.findFirst as jest.Mock).mockResolvedValue({
    id, statusPageId: "page", verifiedAt: null, createdAt: old, updatedAt: old, ...row,
  });
  const result = await resendVerificationEmail(id);
  expect(result.success).toBe(false);
  expect(db.update).not.toHaveBeenCalled();
});

describe("when the verification email cannot be delivered", () => {
  let set: jest.Mock;
  beforeEach(() => {
    (db.query.statusPageSubscribers.findFirst as jest.Mock).mockResolvedValue({
      id, statusPageId: "page", mode: "email", email: "a@example.com", verifiedAt: null, purgeAt: null,
      verificationTokenHash: "old-hash", verificationToken: null, createdAt: old, updatedAt: old,
    });
    (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue({ id: "page", name: "P", language: "en", transactionalLogo: null });
    set = jest.fn().mockReturnValue({ where: jest.fn().mockResolvedValue(undefined) });
    (db.update as jest.Mock).mockReturnValue({ set });
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  it.each([
    ["a failed send", () => mockSendEmail.mockResolvedValueOnce({ success: false })],
    ["a thrown send", () => mockSendEmail.mockRejectedValueOnce(new Error("smtp down"))],
    ["a skipped recipient", () => mockSendEmail.mockResolvedValueOnce({ success: true, skipped: true })],
  ])("restores the old link and reports failure on %s", async (_n, arrange) => {
    arrange();
    const result = await resendVerificationEmail(id);
    expect(result.success).toBe(false);
    expect(result.message).toBe(_n === "a skipped recipient" ? "This address cannot receive email." : "Failed to send verification email. Please try again later.");
    expect(set).toHaveBeenLastCalledWith(expect.objectContaining({ verificationTokenHash: "old-hash", updatedAt: old }));
  });

  it("keeps the new link when the email is sent", async () => {
    expect((await resendVerificationEmail(id)).success).toBe(true);
    expect(set).toHaveBeenCalledTimes(1);
  });
});
