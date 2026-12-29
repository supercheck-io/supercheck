/** @jest-environment node */
import { GET } from "./route";
import { requireAuthContext } from "@/lib/auth-context";
import { checkCapacityLimits } from "@/lib/middleware/plan-enforcement";
import { ExecutionWorkloadError } from "@/lib/execution/execution-policy";
import { checkPermissionWithContext, getUserOrgRole } from "@/lib/rbac/middleware";
import { eq } from "drizzle-orm";
import { runs } from "@/db/schema";

jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(),
  isAuthError: () => false,
}));
jest.mock("@/lib/rbac/middleware", () => ({
  checkPermissionWithContext: jest.fn(),
  getUserOrgRole: jest.fn(),
}));
jest.mock("drizzle-orm", () => {
  const actual = jest.requireActual("drizzle-orm");
  return { ...actual, eq: jest.fn(actual.eq) };
});
jest.mock("@/lib/middleware/plan-enforcement", () => ({
  checkCapacityLimits: jest.fn(),
}));
jest.mock("@/lib/execution/execution-policy", () => ({
  ExecutionWorkloadError: class extends Error {},
}));
jest.mock("@/lib/services/subscription-service", () => ({
  SubscriptionAccessDeniedError: class extends Error {},
}));
jest.mock("@/utils/db", () => {
  const builder: Record<string, unknown> = {};
  for (const method of ["from", "innerJoin", "where"])
    builder[method] = jest.fn(() => builder);
  builder.then = (resolve: (value: unknown[]) => unknown) =>
    Promise.resolve(mockRows).then(resolve);
  return { db: { select: jest.fn(() => builder) } };
});

let mockRows: unknown[] = [];
jest.mock("@/lib/queue", () => ({
  getRedisConnection: jest.fn(async () => ({ zrange: async () => [] })),
}));

beforeEach(() => {
  mockRows = [];
  jest.clearAllMocks();
  jest
    .mocked(requireAuthContext)
    .mockResolvedValue({
      userId: "user",
      organizationId: "org",
      project: { id: "project-1", userRole: "org_admin" },
    } as never);
  jest.mocked(checkPermissionWithContext).mockReturnValue(true);
});

it("reports the organization's capacity alongside its runs", async () => {
  jest
    .mocked(checkCapacityLimits)
    .mockResolvedValue({ runningCapacity: 3, queuedCapacity: 30 });
  const response = await GET();
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toMatchObject({
    running: [],
    queued: [],
    runningCapacity: 3,
    queuedCapacity: 30,
  });
});

it("lists every queued run, also above 100, so the count is right and none looks ended", async () => {
  jest
    .mocked(checkCapacityLimits)
    .mockResolvedValue({ runningCapacity: 10, queuedCapacity: 150 });
  mockRows = Array.from({ length: 150 }, (_, i) => ({
    id: `run-${i}`,
    jobId: null,
    status: "queued",
    projectId: "project-1",
    projectName: "P",
  }));
  const { queued } = await (await GET()).json();
  expect(queued).toHaveLength(150);
});

it("still answers with zero capacity when the organization has no active entitlement", async () => {
  jest
    .mocked(checkCapacityLimits)
    .mockRejectedValue(
      new ExecutionWorkloadError(
        "Execution entitlement required or trial expired",
      ),
    );
  const response = await GET();
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toMatchObject({
    runningCapacity: 0,
    queuedCapacity: 0,
  });
});

it("does not hide an unexpected capacity failure", async () => {
  const log = jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest
    .mocked(checkCapacityLimits)
    .mockRejectedValue(new Error("database unavailable"));
  const response = await GET();
  expect(response.status).toBeGreaterThanOrEqual(500);
  log.mockRestore();
});

it("requires an organization", async () => {
  jest
    .mocked(requireAuthContext)
    .mockResolvedValue({ userId: "user", organizationId: null } as never);
  expect((await GET()).status).toBe(404);
});

it("rejects a caller without run view permission", async () => {
  jest.mocked(checkPermissionWithContext).mockReturnValue(false);
  expect((await GET()).status).toBe(403);
});

it("scopes project-level roles to their project", async () => {
  jest.mocked(checkCapacityLimits).mockResolvedValue({ runningCapacity: 1, queuedCapacity: 1 });
  jest.mocked(requireAuthContext).mockResolvedValue({
    userId: "user",
    organizationId: "org",
    project: { id: "project-1", userRole: "project_editor" },
  } as never);
  await GET();
  expect(eq).toHaveBeenCalledWith(runs.projectId, "project-1");
});

it("does not project-scope org-level roles", async () => {
  jest.mocked(checkCapacityLimits).mockResolvedValue({ runningCapacity: 1, queuedCapacity: 1 });
  await GET();
  expect(eq).not.toHaveBeenCalledWith(runs.projectId, "project-1");
});

it.each(["org_admin", "project_viewer"])("keeps a CLI token of an org-wide %s to its own project", async (role) => {
  jest.mocked(checkCapacityLimits).mockResolvedValue({ runningCapacity: 1, queuedCapacity: 1 });
  jest.mocked(getUserOrgRole).mockResolvedValue(role as never);
  jest.mocked(requireAuthContext).mockResolvedValue({
    userId: "user",
    organizationId: "org",
    isCliAuth: true,
    project: { id: "project-1", userRole: role },
  } as never);
  await GET();
  expect(eq).toHaveBeenCalledWith(runs.projectId, "project-1");
});

it.each([
  ["an org editor demoted to viewer in this project", "project_editor", true],
  ["an org-wide read-only viewer", "project_viewer", false],
])("scopes a project_viewer effective role by the org role: %s", async (_label, orgRole, scoped) => {
  jest.mocked(checkCapacityLimits).mockResolvedValue({ runningCapacity: 1, queuedCapacity: 1 });
  jest.mocked(getUserOrgRole).mockResolvedValue(orgRole as never);
  jest.mocked(requireAuthContext).mockResolvedValue({
    userId: "user",
    organizationId: "org",
    project: { id: "project-1", userRole: "project_viewer" },
  } as never);
  await GET();
  expect(getUserOrgRole).toHaveBeenCalledWith("user", "org");
  if (scoped) expect(eq).toHaveBeenCalledWith(runs.projectId, "project-1");
  else expect(eq).not.toHaveBeenCalledWith(runs.projectId, "project-1");
});
