/** @jest-environment node */
import { PgDialect } from "drizzle-orm/pg-core";

jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
const wheres: unknown[] = [];
let updateRows: unknown[] = [];
let stored: unknown;
jest.mock("@/utils/db", () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ id: "i1", incidentNumber: 1, status: "resolved", postmortem: stored }] }) }) }),
    update: () => ({ set: () => ({ where: (w: unknown) => { wheres.push(w); return { returning: async () => updateRows }; } }) }),
  },
}));

import { POSTMORTEM_STALE_ERROR, savePostmortem } from "./postmortem-save";

const actor = { organizationId: "o", projectId: "p", userId: "u" };
const sections = { summary: "s", impact: "", timeline: "", root_cause: "", contributing_factors: "", follow_ups: "" };
const sql = () => new PgDialect().sqlToQuery(wheres.at(-1) as never);

beforeEach(() => {
  wheres.length = 0;
  updateRows = [{ id: "i1" }];
  stored = { sections: {}, updatedAt: "2026-12-01T10:00:00.000Z" };
});

it("saves without a version check when expectedUpdatedAt is omitted (backward compatible)", async () => {
  expect((await savePostmortem(actor, "i1", sections)).ok).toBe(true);
  expect(sql().sql).not.toContain("updatedAt");
});

it("guards the UPDATE on the version it read", async () => {
  expect((await savePostmortem(actor, "i1", sections, "2026-12-01T10:00:00.000Z")).ok).toBe(true);
  expect(sql().sql).toContain("->>'updatedAt'");
  expect(sql().params).toContain("2026-12-01T10:00:00.000Z");
});

it("rejects the save as stale when the guarded UPDATE matches no row", async () => {
  updateRows = [];
  expect(await savePostmortem(actor, "i1", sections, "2026-11-30T00:00:00.000Z")).toEqual({ ok: false, code: "conflict", stale: true, error: POSTMORTEM_STALE_ERROR });
});

it("treats null as 'there was no post-mortem'", async () => {
  stored = null;
  await savePostmortem(actor, "i1", sections, null);
  expect(sql().sql).toContain("is null");
});
