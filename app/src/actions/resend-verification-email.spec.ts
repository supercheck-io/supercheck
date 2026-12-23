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
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { db } from "@/utils/db";
import { renderStatusPageVerificationEmail } from "@/lib/email-renderer";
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
  let claimedRows: unknown[];
  beforeEach(() => {
    (db.query.statusPageSubscribers.findFirst as jest.Mock).mockResolvedValue({
      id, statusPageId: "page", mode: "email", email: "a@example.com", verifiedAt: null, purgeAt: null,
      verificationTokenHash: "old-hash", verificationToken: null, createdAt: old, updatedAt: old,
    });
    (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue({ id: "page", name: "Acme internal", headline: "Acme Status", language: "en", transactionalLogo: null });
    claimedRows = [{ id }];
    set = jest.fn().mockReturnValue({ where: jest.fn().mockReturnValue(Object.assign(Promise.resolve(undefined), { returning: async () => claimedRows })) });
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
    // The rollback must require the rotated hash and a still-unverified row, and the claim must be conditional.
    const sql = (n: number) => new PgDialect().sqlToQuery(set.mock.results[0].value.where.mock.calls[n][0] as SQL);
    expect(sql(1).sql).toMatch(/"verification_token_hash" = \$\d+ and "status_page_subscribers"\."verified_at" is null/);
    expect(sql(0).sql).toMatch(/"verified_at" is null and \("status_page_subscribers"\."updated_at" is null or "status_page_subscribers"\."updated_at" < \$\d+\)/);
  });

  it("does not send or rotate again when a concurrent resend already claimed the row", async () => {
    claimedRows = [];
    const result = await resendVerificationEmail(id);
    expect(result.success).toBe(false);
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(set).toHaveBeenCalledTimes(1);
  });

  it("keeps the new link when the email is sent", async () => {
    expect((await resendVerificationEmail(id)).success).toBe(true);
    expect(renderStatusPageVerificationEmail).toHaveBeenCalledWith(expect.objectContaining({ statusPageName: "Acme Status" }));
    expect(set).toHaveBeenCalledTimes(1);
  });
});
