/** @jest-environment node */
import { NextRequest } from "next/server";

jest.mock("@/lib/admin", () => ({ requireAdmin: jest.fn() }));
jest.mock("@/lib/admin-errors", () => ({ adminDeniedResponse: () => null }));
jest.mock("@/utils/db", () => ({ db: { select: jest.fn() } }));

import { GET } from "./route";

const { db } = jest.requireMock("@/utils/db") as { db: { select: jest.Mock } };

describe("GET /api/admin/organizations pagination", () => {
  it("400s params outside the safe integer range before querying", async () => {
    db.select.mockClear();
    expect((await GET(new NextRequest("http://localhost/api/admin/organizations?limit=99999999999999999999"))).status).toBe(400);
    expect((await GET(new NextRequest("http://localhost/api/admin/organizations?offset=99999999999999999999"))).status).toBe(400);
    expect((await GET(new NextRequest("http://localhost/api/admin/organizations?limit=9999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999"))).status).toBe(400);
    expect(db.select).not.toHaveBeenCalled();
  });
});
