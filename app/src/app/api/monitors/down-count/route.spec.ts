/** @jest-environment node */
import { GET } from "./route";
import { db } from "@/utils/db";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { requireAuthContext, isAuthError } from "@/lib/auth-context";

const where = jest.fn();
jest.mock("@/utils/db", () => ({ db: { select: jest.fn() } }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn(() => true) }));
jest.mock("@/lib/deletion/visibility", () => ({ liveMonitor: () => "live" }));
jest.mock("drizzle-orm", () => ({
  and: (...parts: unknown[]) => ({ and: parts }),
  eq: (column: unknown, value: unknown) => ({ eq: [column, value] }),
  count: () => "count",
  sql: (parts: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: parts }, ...values),
}));
jest.mock("@/lib/mobile/home", () => ({ monitorState: (now: unknown) => (now instanceof Date ? "state now" : "no time") }));
jest.mock("@/db/schema", () => ({ monitors: { status: "status", projectId: "projectId", organizationId: "organizationId" } }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(async () => ({ organizationId: "org-a", project: { id: "project-a" } })),
  isAuthError: jest.fn(() => false),
  authErrorResponse: () => new Response(JSON.stringify({ error: "Authentication required" }), { status: 401 }),
}));

beforeEach(() => {
  jest.clearAllMocks();
  where.mockResolvedValue([{ down: 3 }]);
  jest.mocked(db.select).mockReturnValue({ from: () => ({ where }) } as never);
});

describe("GET /api/monitors/down-count", () => {
  it("counts live down monitors of the caller's own organization and project only", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ down: 3 });
    expect(where).toHaveBeenCalledWith({
      and: [
        // The Command Center's state: a monitor in planned maintenance or paused is not down.
        "state now = 'down'",
        { eq: ["projectId", "project-a"] },
        { eq: ["organizationId", "org-a"] },
        "live",
      ],
    });
  });

  it("returns 0 when nothing is down", async () => {
    where.mockResolvedValue([]);
    expect(await (await GET()).json()).toEqual({ down: 0 });
  });

  it("refuses without monitor view permission and reads nothing", async () => {
    jest.mocked(checkPermissionWithContext).mockReturnValueOnce(false);
    expect((await GET()).status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
  });

  it("returns 401 without a session", async () => {
    jest.mocked(requireAuthContext).mockRejectedValueOnce(new Error("Authentication required"));
    jest.mocked(isAuthError).mockReturnValueOnce(true);
    expect((await GET()).status).toBe(401);
    expect(db.select).not.toHaveBeenCalled();
  });

  it("hides database errors behind a generic 500", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    where.mockRejectedValue(new Error("connection reset"));
    const response = await GET();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Failed to count monitors" });
    log.mockRestore();
  });
});
