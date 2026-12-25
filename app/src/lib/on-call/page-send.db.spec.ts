/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";

let mockDatabase: ReturnType<typeof drizzle>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));

jest.mock("@react-email/render", () => {
  const { renderToStaticMarkup } = jest.requireActual("react-dom/server");
  return {
    plainTextSelectors: [],
    render: async (el: unknown, opts?: { plainText?: boolean }) =>
      opts?.plainText ? "plain: " + renderToStaticMarkup(el).replace(/<[^>]+>/g, " ") : renderToStaticMarkup(el),
  };
});
const mockSend = jest.fn();
const mockProvider = jest.fn();
jest.mock("@/lib/email-service", () => ({ EmailService: jest.fn(() => ({ sendEmail: (...args: unknown[]) => mockSend(...args) })) }));
jest.mock("@/lib/sre/incident-notifier", () => ({ ...jest.requireActual("@/lib/sre/incident-notifier"), sendToProvider: (...args: unknown[]) => mockProvider(...args) }));

import { onCallDeliveries } from "@/db/schema";

import { sendDelivery } from "./page-send";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `oncall_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;


const [org, project, owner, outsider, incident, run, schedule, channel] = Array.from({ length: 8 }, () => randomUUID()) as [string, string, string, string, string, string, string, string];
const base = { organizationId: org, projectId: project, method: "email" as const };
const send = async (values: Partial<typeof onCallDeliveries.$inferInsert> & { kind: "page" | "fallback" | "shift" | "test" }) =>
  sendDelivery((await mockDatabase.insert(onCallDeliveries).values({ ...base, ...values }).returning())[0]!);

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.pathname = `/${databaseName}`;
  await promisify(execFile)(process.execPath, [path.join(APP_ROOT, "scripts/db-migrate.js")], {
    cwd: APP_ROOT,
    env: { ...process.env, DATABASE_URL: url.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90_000,
  });
  client = postgres(url.toString(), { max: 10, onnotice: () => {} });
  mockDatabase = drizzle(client);
  await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, 'o', ${org}, now())`;
  await client`INSERT INTO projects (id, organization_id, name) VALUES (${project}, ${org}, 'p')`;
  for (const [id, name] of [[owner, "owner"], [outsider, "outsider"]] as const) {
    await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${id}, ${name}, ${`${name}@example.test`}, true, now(), now())`;
  }
  await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${owner}, 'org_owner', now())`;
  await client`INSERT INTO sre_incidents (id, organization_id, project_id, incident_number, title, severity, status) VALUES (${incident}, ${org}, ${project}, 7, 'Checkout is down', 'sev1', 'triggered')`;
  await client`INSERT INTO on_call_runs (id, organization_id, project_id, incident_id, opened_at, steps, repeat_count) VALUES (${run}, ${org}, ${project}, ${incident}, now(), ${JSON.stringify([{ targetType: "user", targetId: owner, waitMinutes: 5 }])}::text::jsonb, 0)`;
  await client`INSERT INTO on_call_schedules (id, organization_id, project_id, name, timezone, rotation, handoff_time, anchor_date) VALUES (${schedule}, ${org}, ${project}, 'Primary', 'Europe/Berlin', 'weekly', '09:00', '2026-12-21')`;
  await client`INSERT INTO notification_providers (id, organization_id, project_id, name, type, config, is_enabled) VALUES (${channel}, ${org}, ${project}, 'ops', 'slack', ${JSON.stringify({ webhookUrl: "https://hooks.slack.test/x" })}::text::jsonb, true)`;
}, 120_000);
beforeEach(() => {
  mockSend.mockReset().mockResolvedValue({ success: true });
  mockProvider.mockReset().mockResolvedValue(true);
});
afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

it("emails the paged person the incident and a link to it", async () => {
  expect(await send({ kind: "page", runId: run, position: 0, userId: owner })).toBe(true);
  const mail = mockSend.mock.calls[0]![0];
  expect(mail.to).toBe("owner@example.test");
  expect(mail.subject).toContain("On-call page: please acknowledge");
  expect(mail.text).toContain("Checkout is down");
  expect(mail.html).toContain(incident);
});

it("never mails a person who cannot open the project's incidents", async () => {
  expect(await send({ kind: "page", runId: run, position: 0, userId: outsider })).toBe(false);
  expect(mockSend).not.toHaveBeenCalled();
});

it("asks for a retry when the mail server fails, and gives up on a refused address", async () => {
  mockSend.mockResolvedValue({ success: false, error: "connection lost" });
  await expect(send({ kind: "page", runId: run, position: 0, userId: owner })).rejects.toThrow("connection lost");
  mockSend.mockResolvedValue({ success: true, skipped: true });
  expect(await send({ kind: "page", runId: run, position: 0, userId: owner })).toBe(false);
});

it("posts to a chat channel, and not to one that was switched off", async () => {
  expect(await send({ kind: "page", method: "chat", runId: run, position: 0, channelId: channel })).toBe(true);
  expect(mockProvider.mock.calls[0]![1].text).toContain("Incident #7 needs someone now: Checkout is down");
  await client`UPDATE notification_providers SET is_enabled = false WHERE id = ${channel}`;
  expect(await send({ kind: "page", method: "chat", runId: run, position: 0, channelId: channel })).toBe(false);
});

it("says when the shift ends in the schedule's time zone, and marks a test as a test", async () => {
  await send({ kind: "shift", userId: owner, scheduleId: schedule, shiftEndsAt: new Date("2026-12-28T08:00:00Z") });
  expect(mockSend.mock.calls[0]![0].text).toMatch(/on call for Primary until Monday[^]*28 December[^]*09:00/);
  await send({ kind: "test", userId: owner });
  expect(mockSend.mock.calls[1]![0]).toMatchObject({ subject: "Test page", text: expect.stringContaining("This is a test") });
});
