/** @jest-environment node */
import { NextRequest } from "next/server";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const VARIABLE = "22222222-2222-4222-8222-222222222222";
const mockStored = { id: VARIABLE, projectId: PROJECT, key: "BASE_URL", type: "variable", isSecret: false, value: "https://old.example.com" };
let mockReturned: unknown[] = [];
let mockLocked: unknown[] = [];
const mockUpdate = () => ({ set: () => ({ where: () => ({ returning: async () => mockReturned }) }) });
const mockAudit = jest.fn();
const mockSend = jest.fn(async (command: { constructor: { name: string }; input: { Key: string } }) => void command);
jest.mock("@/utils/db", () => ({
  db: {
    select: () => ({ from: () => ({ where: async () => [mockStored] }) }),
    update: () => mockUpdate(),
    transaction: async (run: (tx: unknown) => unknown) => run({ select: () => ({ from: () => ({ where: () => ({ for: async () => mockLocked }) }) }), update: () => mockUpdate() }),
  },
}));
jest.mock("@/lib/auth-context", () => ({
  requireUserAuthContext: async () => ({ userId: "u1", isCliAuth: true }),
  isAuthError: () => false,
  authErrorStatus: () => 401,
}));
jest.mock("@/lib/rbac/middleware", () => ({
  resolveProjectPermissionContext: async () => ({ organizationId: "org-1" }),
  checkPermissionWithContext: () => true,
}));
jest.mock("@/lib/deletion/org-state", () => ({ permissionDeniedResponse: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: (...a: unknown[]) => mockAudit(...a) }));
jest.mock("@/lib/s3-proxy", () => ({ getS3Client: () => ({ send: mockSend }) }));
jest.mock("@/lib/encryption", () => ({ encryptValue: jest.fn() }));
import { PUT } from "./route";

const put = (body: string | FormData, type?: string) =>
  PUT(new NextRequest(`http://localhost/api/projects/${PROJECT}/variables/${VARIABLE}`, { method: "PUT", body, headers: type ? { "content-type": type } : undefined }), {
    params: Promise.resolve({ id: PROJECT, variableId: VARIABLE }),
  });

beforeEach(() => jest.clearAllMocks());

it("saves a new value", async () => {
  mockLocked = [mockStored];
  mockReturned = [{ ...mockStored, value: "https://new.example.com" }];
  const res = await put(JSON.stringify({ value: "https://new.example.com" }));
  expect(res.status).toBe(200);
  expect((await res.json()).data.value).toBe("https://new.example.com");
  expect(mockAudit).toHaveBeenCalledTimes(1);
});

it("answers 404 when the variable is deleted while it is being saved", async () => {
  mockLocked = [];
  const res = await put(JSON.stringify({ value: "https://new.example.com" }));
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual({ error: "Variable not found" });
  expect(mockAudit).not.toHaveBeenCalled();
});

it("answers 400, not 500, for a broken form body", async () => {
  expect((await put("not a form", "multipart/form-data; boundary=x")).status).toBe(400);
});

it("answers 404 and removes the uploaded file when a file variable is deleted while it is being saved", async () => {
  mockReturned = [];
  mockStored.type = "file";
  const form = new FormData();
  form.set("file", new File(["a,b\n1,2\n"], "users.csv", { type: "text/csv" }));
  const res = await put(form);
  expect(res.status).toBe(404);
  const [upload, cleanup] = mockSend.mock.calls.map(([command]) => command);
  expect(upload.constructor.name).toBe("PutObjectCommand");
  expect(cleanup.constructor.name).toBe("DeleteObjectCommand");
  expect(cleanup.input.Key).toBe(upload.input.Key);
  expect(mockSend).toHaveBeenCalledTimes(2);
  expect(mockAudit).not.toHaveBeenCalled();
});
