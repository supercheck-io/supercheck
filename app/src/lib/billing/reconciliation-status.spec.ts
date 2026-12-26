/** @jest-environment node */
jest.mock("@/utils/db", () => ({ db: { select: jest.fn() } }));
import { db } from "@/utils/db";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { getBillingReconciliationStatus, isNewReconciliationProblem, REJECTED_USAGE_EVENT_ERROR, RENEWAL_PENDING_USAGE_ERROR } from "./reconciliation-status";

describe("billing reconciliation visibility", () => {
  it("reports stranded usage and receipts without replaying or exposing customer data", async () => {
    jest.mocked(db.select).mockReturnValueOnce({ from: () => ({ where: async () => [{ pendingEvents: 12, parkedEvents: 2, oldestPendingAt: new Date(0) }] }) } as never)
      .mockReturnValueOnce({ from: () => ({ where: async () => [{ pendingReceipts: 3, parkedReceipts: 1 }] }) } as never);
    await expect(getBillingReconciliationStatus()).resolves.toEqual({ pendingEvents: 12, parkedEvents: 2,
      oldestPendingAt: new Date(0), pendingReceipts: 3, parkedReceipts: 1, overdue: true, requiresAttention: true });
  });
  it("does not alert for an empty outbox", async () => {
    jest.mocked(db.select).mockReturnValueOnce({ from: () => ({ where: async () => [{ pendingEvents: 0, parkedEvents: 0, oldestPendingAt: null }] }) } as never)
      .mockReturnValueOnce({ from: () => ({ where: async () => [{ pendingReceipts: 0, parkedReceipts: 0 }] }) } as never);
    await expect(getBillingReconciliationStatus()).resolves.toMatchObject({ requiresAttention: false });
  });
  it("counts rejected events as parked so the attention alert fires", async () => {
    jest.mocked(db.select).mockReturnValueOnce({ from: () => ({ where: async () => [{ pendingEvents: 1, parkedEvents: 1, oldestPendingAt: new Date() }] }) } as never)
      .mockReturnValueOnce({ from: () => ({ where: async () => [{ pendingReceipts: 0, parkedReceipts: 0 }] }) } as never);
    await expect(getBillingReconciliationStatus()).resolves.toMatchObject({ requiresAttention: true });
    expect(REJECTED_USAGE_EVENT_ERROR).toMatch(/manual reconciliation/);
  });
  it("leaves usage waiting for a renewal out of the age check, since it is parked after 24 hours", async () => {
    jest.mocked(db.select).mockReturnValueOnce({ from: () => ({ where: async () => [{ pendingEvents: 1, parkedEvents: 0, oldestPendingAt: null }] }) } as never)
      .mockReturnValueOnce({ from: () => ({ where: async () => [{ pendingReceipts: 0, parkedReceipts: 0 }] }) } as never);
    await getBillingReconciliationStatus();
    const fields = jest.mocked(db.select).mock.calls[0]?.[0] as unknown as { oldestPendingAt: SQL };
    const query = new PgDialect().sqlToQuery(fields.oldestPendingAt);
    expect(query.params).toContain(RENEWAL_PENDING_USAGE_ERROR);
    expect(query.sql).toContain("NOT IN");
  });

  it("raises one unchanged problem once, and again when it changes or comes back", () => {
    const status = { pendingEvents: 0, parkedEvents: 0, parkedEventsKey: null, oldestPendingAt: null, pendingReceipts: 1, parkedReceipts: 1, parkedReceiptsKey: "a", overdue: false, requiresAttention: true };
    const fine = { ...status, pendingReceipts: 0, parkedReceipts: 0, requiresAttention: false };
    expect([status, { ...status, pendingEvents: 9 }, { ...status, parkedReceiptsKey: "b" }, fine, status, status].map(isNewReconciliationProblem))
      .toEqual([true, false, true, false, true, false]);
    const now = jest.spyOn(Date, "now").mockReturnValue(Date.now() + 24 * 3600_000);
    expect([status, status].map(isNewReconciliationProblem)).toEqual([true, false]);
    now.mockRestore();
  });
});
