/** @jest-environment node */
import { NextRequest } from "next/server";

jest.mock("@/utils/db", () => ({ db: { select: jest.fn() } }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(async () => ({ organizationId: "org", project: { id: "p", userRole: "project_viewer" } })),
  isAuthError: () => false,
  authErrorStatus: () => 401,
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn(() => true) }));

import { GET } from "./route";
import { db } from "@/utils/db";

const get = (qs: string) => GET(new NextRequest(`http://localhost/api/analytics/k6?${qs}`));

it.each(["jobId", "leftRunId", "rightRunId"])("answers 400 without touching the database for a malformed %s", async (name) => {
  const res = await get(`${name}=not-a-uuid`);
  expect(res.status).toBe(400);
  expect(db.select).not.toHaveBeenCalled();
});
