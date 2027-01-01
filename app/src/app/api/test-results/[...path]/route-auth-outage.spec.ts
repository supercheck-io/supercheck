/** @jest-environment node */

const mockSession = jest.fn();
jest.mock("@/lib/session-cache", () => ({ getCachedAuthSession: () => mockSession() }));
jest.mock("@/utils/auth", () => ({ auth: { api: {} } }));
jest.mock("@/utils/db", () => ({ db: {} }));
jest.mock("@/lib/s3-proxy", () => ({ fetchFromS3: jest.fn() }));
jest.mock("next/headers", () => ({ headers: async () => new Headers() }));

import { GET } from "./route";

const get = () => GET(new Request("https://app.example/api/test-results/run-id/report/data/failure.png"));

it("asks someone without a session to sign in", async () => {
  mockSession.mockResolvedValue(null);
  expect((await get()).status).toBe(401);
});

// The phone app signs itself out on a 401, so only a session that is really gone may answer it.
it("does not call a session that could not be read signed out", async () => {
  // What Better Auth throws when its session query fails.
  mockSession.mockRejectedValue(Object.assign(new Error("Failed to get session"), { status: "INTERNAL_SERVER_ERROR", statusCode: 500 }));
  expect((await get()).status).toBe(500);
});
