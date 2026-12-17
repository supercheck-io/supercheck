/** @jest-environment node */
jest.mock("@/utils/db", () => ({ db: { update: jest.fn(), transaction: jest.fn(), query: { statusPages: { findFirst: jest.fn() } } } }));
jest.mock("@/lib/middleware/plan-enforcement", () => ({ checkSubscriberLimit: jest.fn() }));
jest.mock("@/lib/middleware/plan-limit-lock", () => ({ insertWithinPlanLimit: jest.fn() }));
jest.mock("@/lib/webhook-delivery.service", () => ({ sendWebhookVerificationChallenge: jest.fn() }));

import { db } from "@/utils/db";
import { PgDialect } from "drizzle-orm/pg-core";
import { insertWithinPlanLimit } from "@/lib/middleware/plan-limit-lock";
import { sendWebhookVerificationChallenge } from "@/lib/webhook-delivery.service";
import { resolveWebhookSecret } from "@/lib/subscriber-tokens";
import { sendWebhookChallenge } from "./webhook-verification";

const params = { subscriberId: "subscriber", endpoint: "https://hooks.example.com", statusPageId: "page" };
let returned: jest.Mock;
beforeEach(() => {
  jest.resetAllMocks();
  returned = jest.fn().mockResolvedValue([{ id: "subscriber" }]);
  jest.mocked(db.update).mockReturnValue({ set: () => ({ where: () => ({ returning: returned }) }) } as never);
  jest.mocked(db.query.statusPages.findFirst).mockResolvedValue({ organizationId: "org" } as never);
  jest.mocked(sendWebhookVerificationChallenge).mockResolvedValue({ success: true });
  jest.mocked(insertWithinPlanLimit).mockImplementation(async (options) => ({ ok: true, row: await options.insert(db) }) as never);
});

it("enforces the per-page plan limit when activating a proven endpoint", async () => {
  jest.mocked(insertWithinPlanLimit).mockResolvedValue({ ok: false, check: { allowed: false, error: "Subscriber limit reached" } } as never);
  await expect(sendWebhookChallenge(params)).resolves.toEqual({ verified: false, error: "Subscriber limit reached" });
  expect(insertWithinPlanLimit).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "org", resource: "subscribers", lockKey: "page" }));
  expect(db.update).toHaveBeenCalledTimes(1);
});
it("leaves the subscriber pending if the plan lock is busy", async () => {
  jest.mocked(insertWithinPlanLimit).mockResolvedValue({ ok: false, busy: true });
  await expect(sendWebhookChallenge(params)).resolves.toMatchObject({ verified: false, error: expect.stringMatching(/retry/i) });
});
it("does not send a challenge to a deleted, purged or already verified subscriber", async () => {
  returned.mockResolvedValue([]);
  await expect(sendWebhookChallenge(params)).resolves.toMatchObject({ verified: false });
  expect(sendWebhookVerificationChallenge).not.toHaveBeenCalled();
});
it("does not report activation when the challenge was superseded or the subscriber removed", async () => {
  returned.mockResolvedValueOnce([{ id: "subscriber" }]).mockResolvedValueOnce([]);
  await expect(sendWebhookChallenge(params)).resolves.toMatchObject({ verified: false, error: expect.stringMatching(/superseded/) });
});
it("activates the current successful challenge", async () => {
  await expect(sendWebhookChallenge(params)).resolves.toEqual({ verified: true });
  expect(db.update).toHaveBeenCalledTimes(2);
});
it("sends the signing secret only in the challenge and stores that same secret in the activation write", async () => {
  const sets: Record<string, unknown>[] = [];
  jest.mocked(db.update).mockReturnValue({ set: (v: Record<string, unknown>) => { sets.push(v); return { where: () => ({ returning: returned }) }; } } as never);
  await expect(sendWebhookChallenge({ ...params, webhookSecret: "s".repeat(64) })).resolves.toEqual({ verified: true });
  expect(sendWebhookVerificationChallenge).toHaveBeenCalledWith(params.endpoint, expect.objectContaining({ signingSecret: "s".repeat(64) }), undefined);
  expect(sets[0]).not.toHaveProperty("webhookSecretEncrypted"); // not while the challenge is pending
  const stored = sets[1].webhookSecretEncrypted as string;
  expect(stored).not.toContain("s".repeat(64));
  expect(resolveWebhookSecret({ webhookSecretEncrypted: stored })).toBe("s".repeat(64));
});
it("sends no secret and leaves the stored one alone when none is supplied", async () => {
  const sets: Record<string, unknown>[] = [];
  jest.mocked(db.update).mockReturnValue({ set: (v: Record<string, unknown>) => { sets.push(v); return { where: () => ({ returning: returned }) }; } } as never);
  await sendWebhookChallenge(params);
  expect(jest.mocked(sendWebhookVerificationChallenge).mock.calls[0][1]).not.toHaveProperty("signingSecret");
  expect(sets[1]).not.toHaveProperty("webhookSecretEncrypted");
});
it("does not activate on an unsuccessful ownership check", async () => {
  jest.mocked(sendWebhookVerificationChallenge).mockResolvedValue({ success: false, statusCode: 200, error: "No echo" });
  await expect(sendWebhookChallenge(params)).resolves.toEqual({ verified: false, error: "No echo" });
  expect(insertWithinPlanLimit).not.toHaveBeenCalled();
});
it("hides network and address-policy detail when the endpoint never answered", async () => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.mocked(sendWebhookVerificationChallenge).mockResolvedValue({
    success: false,
    error: "Direct cloud connectors cannot target private or reserved IP ranges",
  });
  await expect(sendWebhookChallenge(params)).resolves.toEqual({ verified: false, error: "Could not reach the endpoint" });
});
it.each([
  ["The operation was aborted due to timeout", "Endpoint timed out"],
  ["getaddrinfo ENOTFOUND hook.example.com", "Host could not be resolved to an allowed public address"],
  ["connect ECONNREFUSED 93.184.216.34:443", "Connection refused"],
  ["Direct cloud connectors cannot target private or reserved IP ranges", "Host could not be resolved to an allowed public address"],
  ["something odd 10.0.0.1", "Could not reach the endpoint"],
])("gives authenticated owners a safe category for %s", async (error, category) => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.mocked(sendWebhookVerificationChallenge).mockResolvedValue({ success: false, error });
  await expect(sendWebhookChallenge({ ...params, revealReason: true })).resolves.toEqual({ verified: false, error: category });
});
it("resume mode keeps verification state until the proof, then clears quarantine and purge", async () => {
  const sets: Record<string, unknown>[] = [];
  jest.mocked(db.update).mockReturnValue({ set: (v: Record<string, unknown>) => { sets.push(v); return { where: () => ({ returning: returned }) }; } } as never);
  await expect(sendWebhookChallenge({ ...params, resume: true })).resolves.toEqual({ verified: true });
  expect(sets[0]).not.toHaveProperty("verifiedAt");
  expect(sets[1]).toMatchObject({ purgeAt: null, quarantinedAt: null, webhookFailures: 0 });
  expect(sets[1].verifiedAt).toBeInstanceOf(Date);
});
it("resume mode leaves the row alone when the endpoint does not echo the challenge", async () => {
  const sets: Record<string, unknown>[] = [];
  jest.mocked(db.update).mockReturnValue({ set: (v: Record<string, unknown>) => { sets.push(v); return { where: () => ({ returning: returned }) }; } } as never);
  jest.mocked(sendWebhookVerificationChallenge).mockResolvedValue({ success: false, statusCode: 200, error: "No echo" });
  await sendWebhookChallenge({ ...params, resume: true });
  for (const set of sets) {
    expect(set).not.toHaveProperty("verifiedAt");
    expect(set).not.toHaveProperty("quarantinedAt");
    expect(set).not.toHaveProperty("purgeAt");
  }
});

it("resume activation only matches the row as the challenge left it, so a concurrent unsubscribe wins", async () => {
  const wheres: unknown[] = [];
  jest.mocked(db.update).mockReturnValue({ set: () => ({ where: (w: unknown) => { wheres.push(w); return { returning: returned }; } }) } as never);
  await sendWebhookChallenge({ ...params, resume: true });
  const { sql, params: bound } = new PgDialect().sqlToQuery(wheres[1] as never);
  expect(sql).toContain('"updated_at" = $');
  expect(sql).not.toContain("purge_at");
  expect(bound.some((v) => v instanceof Date || typeof v === "string" && /^\d{4}-/.test(v))).toBe(true);
  // the unsubscribe changed the row, so the activation matched nothing
  returned.mockResolvedValueOnce([{ id: "subscriber" }]).mockResolvedValueOnce([]);
  await expect(sendWebhookChallenge({ ...params, resume: true })).resolves.toMatchObject({ verified: false });
});
it("saves the new scope inside the activation, and not when the activation matched nothing", async () => {
  jest.mocked(db.transaction).mockImplementation((async (fn: (tx: typeof db) => unknown) => fn(db)) as never);
  const onActivate = jest.fn().mockResolvedValue(undefined);
  await expect(sendWebhookChallenge({ ...params, resume: true, onActivate })).resolves.toEqual({ verified: true });
  expect(onActivate).toHaveBeenCalledTimes(1);
  onActivate.mockClear();
  returned.mockResolvedValueOnce([{ id: "subscriber" }]).mockResolvedValueOnce([]);
  await sendWebhookChallenge({ ...params, resume: true, onActivate });
  expect(onActivate).not.toHaveBeenCalled();
});
it("a failing scope save fails the activation instead of activating with the wrong scope", async () => {
  jest.mocked(db.transaction).mockImplementation((async (fn: (tx: typeof db) => unknown) => fn(db)) as never);
  const onActivate = jest.fn().mockRejectedValue(new Error("sync failed"));
  await expect(sendWebhookChallenge({ ...params, resume: true, onActivate })).rejects.toThrow("sync failed");
});

it("resume does not start a challenge when a removal changed the row after it was claimed", async () => {
  const claimedAt = new Date();
  const wheres: unknown[] = [];
  jest.mocked(db.update).mockReturnValue({ set: () => ({ where: (w: unknown) => { wheres.push(w); return { returning: returned }; } }) } as never);
  await sendWebhookChallenge({ ...params, resume: true, expectedUpdatedAt: claimedAt });
  const { sql } = new PgDialect().sqlToQuery(wheres[0] as never);
  expect(sql).toContain('"updated_at" = $');
  returned.mockResolvedValue([]); // removal bumped updatedAt, so the version no longer matches
  await expect(sendWebhookChallenge({ ...params, resume: true, expectedUpdatedAt: claimedAt })).resolves.toMatchObject({ verified: false });
  expect(sendWebhookVerificationChallenge).toHaveBeenCalledTimes(1);
});

it("a failed resume challenge removes the pending token it wrote, leaving the row's state as it was", async () => {
  const sets: Record<string, unknown>[] = [];
  jest.mocked(db.update).mockReturnValue({ set: (v: Record<string, unknown>) => { sets.push(v); return { where: () => ({ returning: returned }) }; } } as never);
  jest.mocked(sendWebhookVerificationChallenge).mockResolvedValue({ success: false, statusCode: 200, error: "No echo" });
  await sendWebhookChallenge({ ...params, resume: true });
  expect(sets).toHaveLength(2);
  expect(sets[0]).toMatchObject({ webhookVerificationTokenHash: expect.any(String) });
  expect(sets[1]).toEqual({ webhookVerificationTokenHash: null, webhookVerificationExpiresAt: null });
});

it.each([
  ["activation throws", () => jest.mocked(insertWithinPlanLimit).mockRejectedValue(new Error("A selected component no longer exists"))],
  ["the status page is gone", () => jest.mocked(db.query.statusPages.findFirst).mockResolvedValue(undefined as never)],
])("a resume challenge is abandoned when %s", async (_n, arrange) => {
  const sets: Record<string, unknown>[] = [];
  jest.mocked(db.update).mockReturnValue({ set: (v: Record<string, unknown>) => { sets.push(v); return { where: () => ({ returning: returned }) }; } } as never);
  arrange();
  await sendWebhookChallenge({ ...params, resume: true }).catch(() => undefined);
  expect(sets.at(-1)).toEqual({ webhookVerificationTokenHash: null, webhookVerificationExpiresAt: null });
});

it("with a cooldown, refuses without sending when the row was challenged or changed recently", async () => {
  const wheres: unknown[] = [];
  jest.mocked(db.update).mockReturnValue({ set: () => ({ where: (w: unknown) => { wheres.push(w); return { returning: returned }; } }) } as never);
  returned.mockResolvedValue([]); // the claim's updated_at guard matched nothing
  await expect(sendWebhookChallenge({ ...params, cooldownMs: 60_000 })).resolves.toMatchObject({
    verified: false,
    error: expect.stringContaining("wait a minute"),
  });
  const { sql } = new PgDialect().sqlToQuery(wheres[0] as never);
  expect(sql).toMatch(/"updated_at" is null or .*"updated_at" < \$/);
  expect(sendWebhookVerificationChallenge).not.toHaveBeenCalled();
});

it("without a cooldown, the claim does not depend on when the row last changed", async () => {
  const wheres: unknown[] = [];
  jest.mocked(db.update).mockReturnValue({ set: () => ({ where: (w: unknown) => { wheres.push(w); return { returning: returned }; } }) } as never);
  await sendWebhookChallenge(params);
  const { sql } = new PgDialect().sqlToQuery(wheres[0] as never);
  expect(sql).not.toContain('"updated_at"');
});

describe("rotate mode", () => {
  const capture = () => {
    const sets: Record<string, unknown>[] = [];
    const wheres: unknown[] = [];
    jest.mocked(db.update).mockReturnValue({ set: (v: Record<string, unknown>) => { sets.push(v); return { where: (w: unknown) => { wheres.push(w); return { returning: returned }; } }; } } as never);
    return { sets, wheres };
  };
  const rotate = { ...params, rotate: true, webhookSecret: "r".repeat(64) };

  it("neither claims nor activates on updated_at, so a delivery during the challenge cannot strand the new secret", async () => {
    const { sets, wheres } = capture();
    await expect(sendWebhookChallenge(rotate)).resolves.toEqual({ verified: true });
    for (const w of wheres) expect(new PgDialect().sqlToQuery(w as never).sql).not.toContain('"updated_at"');
    expect(sets[0]).not.toHaveProperty("verifiedAt");
    expect(sets[0]).not.toHaveProperty("updatedAt");
    expect(resolveWebhookSecret({ webhookSecretEncrypted: sets[1].webhookSecretEncrypted as string })).toBe("r".repeat(64));
  });
  it("activates outside the plan-limit lock", async () => {
    capture();
    await sendWebhookChallenge(rotate);
    expect(insertWithinPlanLimit).not.toHaveBeenCalled();
  });
  it("claims only a verified, active, unquarantined row with no live rotation", async () => {
    const { wheres } = capture();
    returned.mockResolvedValue([]);
    await expect(sendWebhookChallenge(rotate)).resolves.toMatchObject({ verified: false, error: expect.stringContaining("rotation") });
    const { sql } = new PgDialect().sqlToQuery(wheres[0] as never);
    expect(sql).toMatch(/"purge_at" is null/);
    expect(sql).toMatch(/"verified_at" is not null/);
    expect(sql).toMatch(/"quarantined_at" is null/);
    expect(sql).toMatch(/"webhook_verification_expires_at" is null or .*"webhook_verification_expires_at" < \$/);
    expect(sendWebhookVerificationChallenge).not.toHaveBeenCalled();
  });
  it("activation matches the challenge token and an unpurged row, and keeps the claim expiry as the cooldown", async () => {
    const { sets, wheres } = capture();
    await sendWebhookChallenge(rotate);
    const { sql } = new PgDialect().sqlToQuery(wheres[1] as never);
    expect(sql).toMatch(/"webhook_verification_token_hash" = \$/);
    expect(sql).toMatch(/"purge_at" is null/);
    expect(sql).not.toContain('"verified_at"');
    expect(sets[1]).not.toHaveProperty("verifiedAt");
    expect(sets[1]).not.toHaveProperty("webhookVerificationExpiresAt");
    expect(sets[1].webhookVerificationTokenHash).toBeNull();
  });
  it("reports a superseded rotation and does not clear the cooldown", async () => {
    const { sets } = capture();
    returned.mockResolvedValueOnce([{ id: "subscriber" }]).mockResolvedValueOnce([]);
    await expect(sendWebhookChallenge(rotate)).resolves.toMatchObject({ verified: false, error: expect.stringMatching(/superseded/) });
    expect(sets.at(-1)).toEqual({ webhookVerificationTokenHash: null });
  });
  it("removes its pending token when the endpoint does not confirm", async () => {
    const { sets } = capture();
    jest.mocked(sendWebhookVerificationChallenge).mockResolvedValue({ success: false, statusCode: 500, error: "No echo" });
    await sendWebhookChallenge(rotate);
    expect(sets.at(-1)).toEqual({ webhookVerificationTokenHash: null });
  });
});

it("signs only a rotation challenge, with the current secret", async () => {
  await sendWebhookChallenge({ ...params, rotate: true, webhookSecret: "n".repeat(64), currentSecret: "o".repeat(64) });
  expect(jest.mocked(sendWebhookVerificationChallenge).mock.calls[0][2]).toBe("o".repeat(64));
  jest.mocked(sendWebhookVerificationChallenge).mockClear();
  await sendWebhookChallenge({ ...params, webhookSecret: "n".repeat(64) }); // first subscribe or admin resend of a pending row
  expect(jest.mocked(sendWebhookVerificationChallenge).mock.calls[0][2]).toBeUndefined();
});
