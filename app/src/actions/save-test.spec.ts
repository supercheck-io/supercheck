/** @jest-environment node */
// Permission denials ask whether the organization is pending deletion; these specs run without a database.
const mockDuplicateNameError = jest.fn();
jest.mock("@/lib/name-conflict", () => ({ duplicateNameError: (...a: unknown[]) => mockDuplicateNameError(...a) }));
jest.mock("@/lib/deletion/org-state", () => {
  const overrides: Record<string, unknown> = {
    isOrgPendingDeletion: async () => false,
    isProjectDeleted: async () => false,
    isProjectOrgPending: async () => false,
    permissionDeniedResponse: async (_org: unknown, message: string) => Response.json({ error: message }, { status: 403 }),
    permissionDeniedResult: async (_org: unknown, message: string) => ({ success: false, error: message, message }),
  };
  return new Proxy({}, { get: (_t, key: string) => (key in overrides ? overrides[key] : jest.requireActual("@/lib/deletion/org-state")[key]) });
});
import { NextRequest } from "next/server";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { saveTest } from "./save-test";
import { assertAgentTestSwitchRunnable } from "@/lib/monitor-write";
import { ExecutionQueueError } from "@/lib/execution-errors";
import { PUT } from "@/app/api/tests/[id]/route";
import { encodeStoredTestScript } from "@/lib/test-script";
import { subscriptionService, SubscriptionAccessDeniedError } from "@/lib/services/subscription-service";

jest.mock("@/lib/services/subscription-service", () => ({
  SubscriptionAccessDeniedError: class extends Error {},
  subscriptionService: {
    blockUntilSubscribed: jest.fn(async () => {}),
    requireValidPolarCustomer: jest.fn(async () => {}),
  },
}));

const mockSet = jest.fn();
let stored = {
  id: "00000000-0000-4000-8000-000000000001",
  script: "",
  type: "browser",
  title: "Before",
  priority: "medium",
};
jest.mock("@/utils/db", () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [stored] }) }),
    }),
    query: { tests: { findFirst: async () => stored } },
    update: () => ({
      set: (data: unknown) => {
        mockSet(data);
        return { where: () => ({ returning: async () => [stored] }) };
      },
    }),
  },
}));
jest.mock("@/lib/project-context", () => ({
  PROJECT_MISMATCH_MESSAGE: "Project changed in another tab",
  requireProjectContext: async () => ({
    userId: "user",
    organizationId: "org",
    project: { id: "project", name: "Project" },
  }),
}));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: async () => ({
    userId: "user",
    organizationId: "org",
    project: { id: "project" },
  }),
  isAuthError: () => false,
}));
jest.mock("@/lib/rbac/middleware", () => ({
  checkPermissionWithContext: jest.fn(() => true),
}));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/requirements-internal", () => ({
  updateCoverageSnapshot: jest.fn(),
}));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/monitor-write", () => ({ ...jest.requireActual("@/lib/monitor-write"), assertAgentTestSwitchRunnable: jest.fn() }));

beforeEach(() => {
  jest.mocked(subscriptionService.blockUntilSubscribed).mockReset().mockResolvedValue();
  jest.mocked(subscriptionService.requireValidPolarCustomer).mockReset().mockResolvedValue();
  jest.mocked(checkPermissionWithContext).mockReturnValue(true);
  mockSet.mockClear();
  stored = {
    id: "00000000-0000-4000-8000-000000000001",
    script: "",
    type: "browser",
    title: "Before",
    priority: "medium",
  };
});

it.each(["blockUntilSubscribed", "requireValidPolarCustomer"] as const)(
  "rejects direct save action before writing when %s denies access",
  async (guard) => {
    jest.mocked(subscriptionService[guard]).mockRejectedValue(new SubscriptionAccessDeniedError("Subscription required", "subscription_required"));
    const result = await saveTest({ id: "00000000-0000-4000-8000-000000000001", title: "Renamed" });
    expect(result).toEqual({ id: "", success: false, error: "Subscription required" });
    expect(mockSet).not.toHaveBeenCalled();
  },
);

// The id and requirementId reach uuid columns; anything else is a bad request, not a database error.
it.each([
  { id: "not-a-uuid" },
  { id: "12345" },
  { requirementId: "not-a-uuid" },
])("rejects a malformed identifier %j before touching the database", async (fields) => {
  const result = await saveTest({ title: "Renamed", ...fields });
  expect(result.success).toBe(false);
  expect(result.id).toBe("");
  expect(mockSet).not.toHaveBeenCalled();
  expect(subscriptionService.blockUntilSubscribed).not.toHaveBeenCalled();
});

// priority and type are CHECK-constrained columns: a bad value is a validation error, not a database error.
it.each([{ priority: "urgent" }, { type: "bogus" }])("rejects %j before touching the database", async (fields) => {
  const result = await saveTest({ title: "Renamed", ...fields } as never);
  expect(result.success).toBe(false);
  expect(mockSet).not.toHaveBeenCalled();
  expect(subscriptionService.blockUntilSubscribed).not.toHaveBeenCalled();
});

describe("saveTest unique-name race", () => {
  const violation = Object.assign(new Error("duplicate key"), { code: "23505", constraint_name: "tests_project_lower_title_idx" });
  const friendly = 'A test named "Renamed" already exists in this project. Choose a different name.';
  const dbMock = () => (jest.requireMock("@/utils/db") as { db: Record<string, unknown> }).db;

  it("returns the friendly error when the insert loses the race", async () => {
    const db = dbMock();
    db.insert = () => ({ values: () => Promise.reject(violation) });
    const result = await saveTest({ title: "Renamed" });
    delete db.insert;
    expect(result).toEqual({ id: "", success: false, error: friendly });
  });

  it("returns the friendly error when the update loses the race", async () => {
    const db = dbMock();
    const original = db.update;
    db.update = () => ({ set: () => ({ where: () => ({ returning: () => Promise.reject(violation) }) }) });
    const result = await saveTest({ id: "00000000-0000-4000-8000-000000000001", title: "Renamed" });
    db.update = original;
    expect(result).toEqual({ id: "", success: false, error: friendly });
  });
});

it("checks the authenticated organization before a permitted save", async () => {
  expect(await update("action", {})).toBe(true);
  expect(subscriptionService.blockUntilSubscribed).toHaveBeenCalledWith("org");
  expect(subscriptionService.requireValidPolarCustomer).toHaveBeenCalledWith("org");
});

async function update(
  flow: string,
  fields: { script?: string; type?: "browser" | "performance" },
) {
  if (flow === "action")
    return (await saveTest({ id: "00000000-0000-4000-8000-000000000001", title: "Renamed", ...fields }))
      .success;
  return (
    (
      await PUT(
        new NextRequest("http://localhost/api/tests/00000000-0000-4000-8000-000000000001", {
          method: "PUT",
          headers: { origin: "http://localhost" },
          body: JSON.stringify({ title: "Renamed", ...fields }),
        }),
        { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }) },
      )
    ).status === 200
  );
}

it.each(["action", "api"])(
  "preserves legacy script and type on metadata-only %s updates",
  async (flow) => {
    stored.script = encodeStoredTestScript(
      "import http from 'k6/http'; const broken = ;",
    );
    stored.type = "performance";
    expect(await update(flow, {})).toBe(true);
    expect(mockSet).toHaveBeenCalledWith(
      expect.objectContaining({ script: stored.script, type: "performance" }),
    );
  },
);

it.each(["action", "api"])(
  "still validates explicitly submitted source in %s",
  async (flow) => {
    expect(await update(flow, { script: "const broken = ;" })).toBe(false);
    expect(mockSet).not.toHaveBeenCalled();
  },
);

it.each(["action", "api"])(
  "still validates type-only changes in %s",
  async (flow) => {
    stored.script = encodeStoredTestScript("console.log('browser');");
    expect(await update(flow, { type: "performance" })).toBe(false);
  },
);

it.each(["action", "api"])(
  "allows legacy size and complexity limits to remain untouched in %s",
  async (flow) => {
    for (const script of ["a++;".repeat(1001), "//" + "a".repeat(1_000_001)]) {
      stored.script = encodeStoredTestScript(script);
      expect(await update(flow, {})).toBe(true);
      expect(mockSet).toHaveBeenLastCalledWith(
        expect.objectContaining({ script: stored.script }),
      );
    }
  },
);

it.each([
  [{ id: "00000000-0000-4000-8000-000000000001", title: "T" }, "Insufficient permissions to edit tests"],
  [{ title: "T" }, "Insufficient permissions to create tests"],
])("denies %p before lookup or validation", async (input, error) => {
  jest.mocked(checkPermissionWithContext).mockReturnValue(false);
  const result = await saveTest({ ...input, script: "const a = ;" });
  expect(result).toEqual({ id: "", success: false, error, message: error });
  expect(mockSet).not.toHaveBeenCalled();
});

it.each(["action", "api"])(
  "rejects an edit of a legacy row whose stored type is no longer allowed, before writing, in %s",
  async (flow) => {
    stored.type = "legacy_type";
    try {
      expect(await update(flow, {})).toBe(false);
      expect(mockSet).not.toHaveBeenCalled();
    } finally {
      stored.type = "browser";
    }
  },
);

it("names the unsupported stored type in the action error", async () => {
  stored.type = "legacy_type";
  try {
    const result = await saveTest({ id: "00000000-0000-4000-8000-000000000001", title: "T" });
    expect(result.error).toContain('Test type "legacy_type" is no longer supported');
  } finally {
    stored.type = "browser";
  }
});

it("rejects a description over the API limit in the save action too", async () => {
  const result = await saveTest({ id: "00000000-0000-4000-8000-000000000001", title: "T", description: "a".repeat(1001) });
  expect(result.success).toBe(false);
  expect(mockSet).not.toHaveBeenCalled();
});

it("counts a supplementary-plane title character once in the save action too", async () => {
  const id = "00000000-0000-4000-8000-000000000001";
  expect((await saveTest({ id, title: "😀".repeat(255) })).success).toBe(true);
  const tooLong = await saveTest({ id, title: "😀".repeat(256) });
  expect(tooLong.success).toBe(false);
  expect(tooLong.error).toBe("Invalid test data");
});

it("ignores ownership columns supplied to the save action", async () => {
  const result = await saveTest({
    id: "00000000-0000-4000-8000-000000000001",
    title: "Renamed",
    createdByUserId: "00000000-0000-4000-8000-0000000000aa",
    projectId: "00000000-0000-4000-8000-0000000000bb",
  } as Parameters<typeof saveTest>[0]);
  expect(result.success).toBe(true);
  const set = mockSet.mock.calls[0][0];
  expect(set).not.toHaveProperty("createdByUserId");
  expect(set).not.toHaveProperty("projectId");
  expect(set).not.toHaveProperty("organizationId");
});

it("refuses a name another test in the project already uses", async () => {
  const message = 'A test named "Renamed" already exists in this project. Choose a different name.';
  mockDuplicateNameError.mockResolvedValueOnce(message);
  const result = await saveTest({ id: "00000000-0000-4000-8000-000000000001", title: "Renamed" } as Parameters<typeof saveTest>[0]);
  expect(result).toEqual({ id: "", success: false, error: message });
  expect(mockDuplicateNameError).toHaveBeenCalledWith("test", expect.any(String), "Renamed", expect.objectContaining({ id: "00000000-0000-4000-8000-000000000001" }));
  expect(mockSet).not.toHaveBeenCalled();
});

describe("PUT /api/tests/[id] request hardening", () => {
  const id = "00000000-0000-4000-8000-000000000001";
  const put = (body: string, headers: Record<string, string> = { origin: "http://localhost" }) =>
    PUT(new NextRequest(`http://localhost/api/tests/${id}`, { method: "PUT", headers, body }), {
      params: Promise.resolve({ id }),
    });

  it("rejects cross-origin requests", async () => {
    expect((await put("{}", { origin: "https://evil.example" })).status).toBe(403);
    expect(mockSet).not.toHaveBeenCalled();
  });

  it("returns 400 for invalid JSON", async () => {
    expect((await put("{nope")).status).toBe(400);
  });

  it.each([
    { title: "   " },
    { title: 5 },
    { title: "a".repeat(256) },
    { description: 5 },
    { description: "a".repeat(1001) },
  ])("returns 400 for invalid fields %j", async (body) => {
    expect((await put(JSON.stringify(body))).status).toBe(400);
    expect(mockSet).not.toHaveBeenCalled();
  });

  it("counts a supplementary-plane title character once, like the database column", async () => {
    expect((await put(JSON.stringify({ title: "😀".repeat(255) }))).status).toBe(200);
  });

  it("answers 409 with the reason when the new title is taken", async () => {
    mockDuplicateNameError.mockResolvedValueOnce("A test named \"Hi\" already exists in this project. Choose a different name.");
    const res = await put(JSON.stringify({ title: "Hi" }));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/already exists/);
    expect(mockSet).not.toHaveBeenCalled();
  });

  it("answers 409 when a concurrent rename wins the unique index after the name check passed", async () => {
    const { db } = jest.requireMock("@/utils/db") as { db: { update: unknown } };
    const original = db.update;
    const violation = Object.assign(new Error("duplicate key"), { code: "23505", constraint_name: "tests_project_lower_title_idx" });
    db.update = () => ({ set: () => ({ where: () => ({ returning: () => Promise.reject(violation) }) }) });
    const res = await put(JSON.stringify({ title: "Hi" }));
    db.update = original;
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('A test named "Hi" already exists in this project. Choose a different name.');
  });

  it("skips the name check when the title is not sent, so a legacy duplicate stays editable", async () => {
    mockDuplicateNameError.mockClear();
    expect((await put(JSON.stringify({ description: "only this" }))).status).toBe(200);
    expect(mockDuplicateNameError).not.toHaveBeenCalled();
  });

  it("trims the title and accepts a null description", async () => {
    expect((await put(JSON.stringify({ title: "  Hi  ", description: null }))).status).toBe(200);
    expect(mockSet).toHaveBeenCalledWith(expect.objectContaining({ title: "Hi", description: null }));
  });
});

describe("saveTest switching to agent", () => {
  it("returns the safe queue error for any ExecutionQueueError and does not write", async () => {
    jest.mocked(assertAgentTestSwitchRunnable).mockRejectedValueOnce(new ExecutionQueueError("queue_unavailable", "redis down at 10.0.0.1"));
    const result = await saveTest({ id: "00000000-0000-4000-8000-000000000001", title: "T", type: "agent", script: "// agent" } as never);
    expect(result).toMatchObject({ success: false, error: "Execution queue temporarily unavailable" });
    expect(mockSet).not.toHaveBeenCalled();
  });
});

describe("saveTest expected project", () => {
  const input = { id: "00000000-0000-4000-8000-000000000001", title: "Renamed" };

  it("refuses the save and writes nothing when another tab switched the project", async () => {
    expect(await saveTest(input, "other-project")).toEqual({ id: "", success: false, error: "Project changed in another tab" });
    expect(mockSet).not.toHaveBeenCalled();
  });

  it("saves when the expected project is the active one", async () => {
    expect((await saveTest(input, "project")).success).toBe(true);
    expect(mockSet).toHaveBeenCalled();
  });
});
