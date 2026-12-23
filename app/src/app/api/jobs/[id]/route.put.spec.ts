/** @jest-environment node */
import { NextRequest } from "next/server";

const mockUpdateJob = jest.fn();
jest.mock("@/lib/server-actions/update-job", () => ({ JOB_CONFLICT_ERROR: "conflict!", updateJob: (...a: unknown[]) => mockUpdateJob(...a) }));
jest.mock("@/utils/db", () => ({ db: { query: { jobs: { findFirst: jest.fn(async () => ({ id: "ok" })) } } } }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(async () => ({ userId: "u", organizationId: "o", project: { id: "p", name: "P", userRole: "admin" } })),
  isAuthError: jest.fn(() => false),
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn(() => true) }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/resource-deletion/job", () => ({ deleteJobWithContext: jest.fn() }));

import { db } from "@/utils/db";
import { PATCH, PUT } from "./route";

it("PUT applies the update to the job in the URL even if the body carries another jobId", async () => {
  mockUpdateJob.mockResolvedValue({ success: true, job: {} });
  const urlId = "018f0000-0000-7000-8000-000000000001";
  const req = new NextRequest(`http://localhost/api/jobs/${urlId}`, { method: "PUT", body: JSON.stringify({ jobId: "018f0000-0000-7000-8000-000000000002", name: "x" }) });
  await PUT(req, { params: Promise.resolve({ id: urlId }) });
  expect(mockUpdateJob.mock.calls[0][0].jobId).toBe(urlId);
});

it("PUT answers 409 for a stale update and 400 for other failures", async () => {
  const urlId = "018f0000-0000-7000-8000-000000000001";
  const call = () => PUT(new NextRequest(`http://localhost/api/jobs/${urlId}`, { method: "PUT", body: JSON.stringify({ name: "x" }) }), { params: Promise.resolve({ id: urlId }) });
  mockUpdateJob.mockResolvedValueOnce({ success: false, message: "conflict!" });
  expect((await call()).status).toBe(409);
  mockUpdateJob.mockResolvedValueOnce({ success: false, message: "invalid" });
  expect((await call()).status).toBe(400);
});

it("PUT and PATCH answer 409 with the reason when the new name is taken", async () => {
  const urlId = "018f0000-0000-7000-8000-000000000001";
  const taken = { success: false, message: 'A job named "x" already exists in this project. Choose a different name.', code: "name_taken" };
  mockUpdateJob.mockResolvedValueOnce(taken);
  const put = await PUT(new NextRequest(`http://localhost/api/jobs/${urlId}`, { method: "PUT", body: JSON.stringify({ name: "x" }) }), { params: Promise.resolve({ id: urlId }) });
  expect(put.status).toBe(409);
  expect((await put.json()).error).toMatch(/already exists/);
  mockUpdateJob.mockResolvedValueOnce(taken);
  const patch = await PATCH(new NextRequest(`http://localhost/api/jobs/${urlId}`, { method: "PATCH", body: JSON.stringify({ name: "x" }) }), { params: Promise.resolve({ id: urlId }) });
  expect(patch.status).toBe(409);
});

it.each([["PUT", PUT], ["PATCH", PATCH]])("%s keeps the stored schedule, description and alerts when the body omits them", async (method, handler) => {
  const alertConfig = { enabled: true, notificationProviders: ["n1"], alertOnFailure: true };
  jest.mocked(db.query.jobs.findFirst).mockResolvedValueOnce({ id: "ok", name: "Old", description: "Stored", cronSchedule: "0 * * * *", alertConfig } as never);
  mockUpdateJob.mockResolvedValueOnce({ success: true, job: {} });
  const urlId = "018f0000-0000-7000-8000-000000000001";
  await handler(new NextRequest(`http://localhost/api/jobs/${urlId}`, { method, body: JSON.stringify({ name: "renamed", tests: [{ id: urlId }] }) }), { params: Promise.resolve({ id: urlId }) });
  const [data, ctx] = mockUpdateJob.mock.calls.at(-1)!;
  expect(data).toMatchObject({ name: "renamed", description: "Stored", cronSchedule: "0 * * * *", alertConfig, tests: [{ id: urlId }] });
  expect(ctx.inherited).toEqual({ cronSchedule: true, alertConfig: true, description: true });
});

it.each([["PUT", PUT], ["PATCH", PATCH]])("%s applies stored values only if the job is unchanged since they were read", async (method, handler) => {
  const urlId = "018f0000-0000-7000-8000-000000000001";
  const updatedAt = new Date("2026-01-02T03:04:05.678Z");
  const send = async (body: object) => {
    jest.mocked(db.query.jobs.findFirst).mockResolvedValueOnce({ id: "ok", name: "Old", updatedAt } as never);
    mockUpdateJob.mockResolvedValueOnce({ success: true, job: {} });
    await handler(new NextRequest(`http://localhost/api/jobs/${urlId}`, { method, body: JSON.stringify(body) }), { params: Promise.resolve({ id: urlId }) });
    return mockUpdateJob.mock.calls.at(-1)![0].expectedUpdatedAt;
  };
  expect(await send({ name: "renamed" })).toBe(updatedAt.toISOString());
  expect(await send({ name: "renamed", expectedUpdatedAt: "2026-01-01T00:00:00.000Z" })).toBe("2026-01-01T00:00:00.000Z");
  expect(await send({ name: "n", description: "d", cronSchedule: "", alertConfig: { enabled: false } })).toBeUndefined();
});

it.each([["PUT", PUT], ["PATCH", PATCH]])("%s guards stored values of a job that was never updated", async (method, handler) => {
  const urlId = "018f0000-0000-7000-8000-000000000001";
  const send = async (body: object) => {
    jest.mocked(db.query.jobs.findFirst).mockResolvedValueOnce({ id: "ok", name: "Old", updatedAt: null } as never);
    mockUpdateJob.mockResolvedValueOnce({ success: true, job: {} });
    await handler(new NextRequest(`http://localhost/api/jobs/${urlId}`, { method, body: JSON.stringify(body) }), { params: Promise.resolve({ id: urlId }) });
    return mockUpdateJob.mock.calls.at(-1)![0].expectedUpdatedAt;
  };
  expect(await send({ name: "renamed" })).toBeNull();
  // The null that GET returned, sent back with every field.
  expect(await send({ name: "n", description: "d", cronSchedule: "", alertConfig: { enabled: false }, expectedUpdatedAt: null })).toBeNull();
});

it("PUT clears the schedule and description when the body sends empty strings", async () => {
  jest.mocked(db.query.jobs.findFirst).mockResolvedValueOnce({ id: "ok", name: "Old", description: "Stored", cronSchedule: "0 * * * *" } as never);
  mockUpdateJob.mockResolvedValueOnce({ success: true, job: {} });
  const urlId = "018f0000-0000-7000-8000-000000000001";
  await PUT(new NextRequest(`http://localhost/api/jobs/${urlId}`, { method: "PUT", body: JSON.stringify({ description: "", cronSchedule: "" }) }), { params: Promise.resolve({ id: urlId }) });
  expect(mockUpdateJob.mock.calls.at(-1)![0]).toMatchObject({ name: "Old", description: "", cronSchedule: "" });
});

it("PUT and PATCH name the reason when alerts are refused", async () => {
  const urlId = "018f0000-0000-7000-8000-000000000001";
  const error = "At least one notification channel must be selected when alerts are enabled";
  for (const [method, handler] of [["PUT", PUT], ["PATCH", PATCH]] as const) {
    mockUpdateJob.mockResolvedValueOnce({ success: false, error });
    const res = await handler(new NextRequest(`http://localhost/api/jobs/${urlId}`, { method, body: JSON.stringify({ alertConfig: { enabled: true } }) }), { params: Promise.resolve({ id: urlId }) });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(error);
  }
});

it("PATCH forwards neither stored tests nor a stored description it was not given", async () => {
  mockUpdateJob.mockResolvedValue({ success: true, job: {} });
  const urlId = "018f0000-0000-7000-8000-000000000001";
  await PATCH(new NextRequest(`http://localhost/api/jobs/${urlId}`, { method: "PATCH", body: JSON.stringify({ name: "renamed" }) }), { params: Promise.resolve({ id: urlId }) });
  const [data, ctx] = mockUpdateJob.mock.calls.at(-1)!;
  expect(data.tests).toBeUndefined();
  expect(ctx.inherited.description).toBe(true);
});

it("PUT returns the schedule warning, and no next run, in the HTTP response", async () => {
  const urlId = "018f0000-0000-7000-8000-000000000001";
  mockUpdateJob.mockResolvedValueOnce({ success: true, job: { id: urlId, nextRunAt: null, warning: "Schedule could not be registered" } });
  const res = await PUT(new NextRequest(`http://localhost/api/jobs/${urlId}`, { method: "PUT", body: JSON.stringify({ name: "x" }) }), { params: Promise.resolve({ id: urlId }) });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ warning: "Schedule could not be registered", nextRunAt: null });
});

it.each(["null", "[]", "5", '"str"'])("PUT and PATCH answer 400 for the non-object body %s instead of a 500 or a no-op", async (body) => {
  mockUpdateJob.mockClear();
  const urlId = "018f0000-0000-7000-8000-000000000001";
  for (const handler of [PUT, PATCH]) {
    const res = await handler(new NextRequest(`http://localhost/api/jobs/${urlId}`, { method: handler === PUT ? "PUT" : "PATCH", body }), { params: Promise.resolve({ id: urlId }) });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Request body must be a JSON object");
  }
  expect(mockUpdateJob).not.toHaveBeenCalled();
});
