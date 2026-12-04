const mockLimit = jest.fn();
const mockWhere = jest.fn(() => ({ limit: mockLimit }));
jest.mock("@/utils/db", () => ({ db: { select: () => ({ from: () => ({ where: mockWhere }) }) } }));

import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { duplicateNameError } from "./name-conflict";

const whereSql = () => new PgDialect().sqlToQuery((mockWhere.mock.calls as unknown as [SQL][])[0][0]).sql;

beforeEach(() => jest.clearAllMocks());

it("names the clash and asks for a different name", async () => {
  mockLimit.mockResolvedValueOnce([{ id: "other" }]);
  expect(await duplicateNameError("test", "p1", "  Checkout  ")).toBe(
    'A test named "Checkout" already exists in this project. Choose a different name.',
  );
});

it("allows a name no other item uses", async () => {
  mockLimit.mockResolvedValueOnce([]);
  expect(await duplicateNameError("job", "p1", "Nightly")).toBeNull();
});

// Legacy duplicates must stay editable: saving with the current name never queries.
it("allows keeping the current name, ignoring case and spaces", async () => {
  expect(await duplicateNameError("job", "p1", " nightly ", { id: "j1", name: "Nightly" })).toBeNull();
  expect(mockWhere).not.toHaveBeenCalled();
});

it("checks a rename against the other items", async () => {
  mockLimit.mockResolvedValueOnce([{ id: "j2" }]);
  expect(await duplicateNameError("job", "p1", "Hourly", { id: "j1", name: "Nightly" })).toMatch(/A job named "Hourly"/);
});

// Deleting a job only marks it until the purge; its name must be free at once.
it("ignores jobs being deleted, and scopes the check to the project", async () => {
  mockLimit.mockResolvedValueOnce([]);
  await duplicateNameError("job", "p1", "Nightly");
  expect(whereSql()).toMatch(/"deleting_at" is null/);
  expect(whereSql()).toMatch(/"project_id" = \$1/);
});

it("does not apply the job deletion filter to tests", async () => {
  mockLimit.mockResolvedValueOnce([]);
  await duplicateNameError("test", "p1", "Checkout");
  expect(whereSql()).not.toMatch(/deleting_at/);
});

it("compares names without surrounding tabs or newlines, on both sides", async () => {
  mockLimit.mockResolvedValueOnce([]);
  await duplicateNameError("job", "p1", "\tNightly\n");
  const query = new PgDialect().sqlToQuery((mockWhere.mock.calls as unknown as [SQL][])[0][0]);
  expect(query.sql).toMatch(/lower\(normalize\(btrim\("jobs"\."name", E' \\t\\r\\n'\), NFC\)\)/);
  expect(query.params).toContain("nightly");
});

it("treats a composed and a decomposed accent as the same name", async () => {
  expect(await duplicateNameError("job", "p1", "Café", { id: "j1", name: "Café" })).toBeNull();
  mockLimit.mockResolvedValueOnce([]);
  await duplicateNameError("job", "p1", "Café");
  expect(new PgDialect().sqlToQuery((mockWhere.mock.calls as unknown as [SQL][])[0][0]).params).toContain("café");
});

// btrim in the unique index leaves U+00A0; the incoming name must not lose it either, or the preflight and index disagree.
it("keeps a trailing non-breaking space, like the index expression", async () => {
  mockLimit.mockResolvedValueOnce([]);
  await duplicateNameError("job", "p1", "Nightly\u00a0");
  expect(new PgDialect().sqlToQuery((mockWhere.mock.calls as unknown as [SQL][])[0][0]).params).toContain("nightly\u00a0");
});

describe("duplicateNameError normalization cost", () => {
  it("trims a very long whitespace run in linear time", async () => {
    const name = "a" + "\t".repeat(200_000) + "b" + "\t".repeat(200_000);
    const started = Date.now();
    await duplicateNameError("test", "p1", name, { id: "x", name });
    expect(Date.now() - started).toBeLessThan(500);
  });
});
