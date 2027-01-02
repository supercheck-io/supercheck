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
jest.mock("@/utils/auth", () => ({ auth: { api: {} } }));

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
const send = async (values: Partial<typeof onCallDeliveries.$inferInsert> & { kind: "page" | "fallback" | "shift" | "upcoming" | "removed" | "test" }) =>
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
  await client`INSERT INTO on_call_runs (id, organization_id, project_id, incident_id, opened_at, steps, repeat_count) SELECT ${run}, ${org}, ${project}, id, created_at, ${JSON.stringify([{ targetType: "user", targetId: owner, waitMinutes: 5 }])}::text::jsonb, 0 FROM sre_incidents WHERE id = ${incident}`;
  await client`INSERT INTO on_call_schedules (id, organization_id, name, timezone, rotation, handoff_time, anchor_date) VALUES (${schedule}, ${org}, 'Primary', 'Europe/Berlin', 'weekly', '09:00', '2026-12-21')`;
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
  expect(await send({ kind: "page", runId: run, position: 0, userId: owner })).toBe("sent");
  const mail = mockSend.mock.calls[0]![0];
  expect(mail.to).toBe("owner@example.test");
  expect(mail.subject).toContain("On-call page: please acknowledge");
  expect(mail.text).toContain("Checkout is down");
  expect(mail.html).toContain(incident);
});

it("never mails a person who cannot open the project's incidents", async () => {
  expect(await send({ kind: "page", runId: run, position: 0, userId: outsider })).toBe("failed");
  expect(mockSend).not.toHaveBeenCalled();
});

it("asks for a retry when the mail server fails, and gives up on a refused address", async () => {
  mockSend.mockResolvedValue({ success: false, error: "connection lost" });
  await expect(send({ kind: "page", runId: run, position: 0, userId: owner })).rejects.toThrow("connection lost");
  mockSend.mockResolvedValue({ success: true, skipped: true });
  expect(await send({ kind: "page", runId: run, position: 0, userId: owner })).toBe("failed");
});

it("posts to a chat channel, and not to one that was switched off", async () => {
  expect(await send({ kind: "page", method: "chat", runId: run, position: 0, channelId: channel })).toBe("sent");
  expect(mockProvider.mock.calls[0]![1].text).toContain("Incident #7 needs someone now: Checkout is down");
  await client`UPDATE notification_providers SET is_enabled = false WHERE id = ${channel}`;
  expect(await send({ kind: "page", method: "chat", runId: run, position: 0, channelId: channel })).toBe("failed");
});

it.each([
  ["acknowledged", "UPDATE sre_incidents SET acknowledged_at = now()", "UPDATE sre_incidents SET acknowledged_at = NULL"],
  ["resolved", "UPDATE sre_incidents SET status = 'resolved'", "UPDATE sre_incidents SET status = 'triggered'"],
  ["reopened", "UPDATE sre_incidents SET reopened_at = now()", "UPDATE sre_incidents SET reopened_at = NULL"],
])("sends nothing for an incident that was %s after the message was taken", async (_, change, undo) => {
  await client.unsafe(change);
  try {
    expect(await send({ kind: "page", runId: run, position: 0, userId: owner })).toBe("cancelled");
    expect(mockSend).not.toHaveBeenCalled();
  } finally {
    await client.unsafe(undo);
  }
});

it("still mails the admins once every step has run", async () => {
  await client`UPDATE on_call_runs SET status = 'exhausted'`;
  expect(await send({ kind: "fallback", runId: run, position: 1, userId: owner })).toBe("sent");
});

describe("shift notices", () => {
  beforeAll(async () => {
    await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps, repeat_count) VALUES (${randomUUID()}, ${org}, ${project}, 'Policy', ${JSON.stringify([{ targetType: "schedule", targetId: schedule, waitMinutes: 5 }])}::text::jsonb, 0)`;
  });
  const cover = async (userId: string, from: string, until: string) => {
    await client`DELETE FROM on_call_overrides`;
    await client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at) VALUES (${randomUUID()}, ${schedule}, ${userId}, now() + ${from}::interval, now() + ${until}::interval)`;
  };
  const inBerlin = (hours: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", weekday: "long", day: "numeric", month: "long" }).format(new Date(Date.now() + hours * 3_600_000));
  const atBerlin = (date: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", weekday: "long", day: "numeric", month: "long" }).format(date);

  it("says until when, in the schedule's time zone, and nothing once it is someone else's shift", async () => {
    await cover(owner, "-1 hour", "30 hours");
    expect(await send({ kind: "shift", userId: owner, scheduleId: schedule })).toBe("sent");
    expect(mockSend.mock.calls[0]![0].text).toContain("on call for Primary until");
    expect(mockSend.mock.calls[0]![0].text.replace(/,/g, "")).toContain(inBerlin(30).replace(/,/g, ""));
    await client`DELETE FROM on_call_overrides`;
    expect(await send({ kind: "shift", userId: owner, scheduleId: schedule })).toBe("cancelled");
  });

  it("says when a shift starts the day before, and nothing when it was taken away or has started", async () => {
    await cover(owner, "20 hours", "30 hours");
    expect(await send({ kind: "upcoming", userId: owner, scheduleId: schedule })).toBe("sent");
    expect(mockSend.mock.calls[0]![0]).toMatchObject({ subject: "[Supercheck] You are on call soon", text: expect.stringMatching(/on call for Primary from [^]* until [^]*Starts[^]*Ends/) });
    await cover(owner, "-1 hour", "30 hours");
    expect(await send({ kind: "upcoming", userId: owner, scheduleId: schedule })).toBe("cancelled");
    await client`DELETE FROM on_call_overrides`;
    expect(await send({ kind: "upcoming", userId: owner, scheduleId: schedule })).toBe("cancelled");
  });

  it("sends nothing once no policy uses the schedule", async () => {
    await cover(owner, "-1 hour", "30 hours");
    await client`UPDATE escalation_policies SET steps = ${JSON.stringify([{ targetType: "user", targetId: owner, waitMinutes: 5 }])}::text::jsonb`;
    try {
      expect(await send({ kind: "shift", userId: owner, scheduleId: schedule })).toBe("cancelled");
      expect(mockSend).not.toHaveBeenCalled();
    } finally {
      await client`UPDATE escalation_policies SET steps = ${JSON.stringify([{ targetType: "schedule", targetId: schedule, waitMinutes: 5 }])}::text::jsonb`;
    }
  });

  it("counts shifts of the same person that follow at once as one", async () => {
    await cover(owner, "-1 hour", "30 hours");
    await client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at) SELECT ${randomUUID()}, schedule_id, user_id, ends_at, ends_at + interval '48 hours' FROM on_call_overrides`;
    expect(await send({ kind: "shift", userId: owner, scheduleId: schedule })).toBe("sent");
    expect(mockSend.mock.calls[0]![0].text.replace(/,/g, "")).toContain(`until ${inBerlin(78).replace(/,/g, "")}`);
  });

  it("says when cover of more than a month ends", async () => {
    await cover(owner, "-1 hour", "35 days");
    expect(await send({ kind: "shift", userId: owner, scheduleId: schedule })).toBe("sent");
    expect(mockSend.mock.calls[0]![0].text).toContain("until");
  });

  it("marks a test as a test", async () => {
    await send({ kind: "test", userId: owner });
    expect(mockSend.mock.calls[0]![0]).toMatchObject({ subject: "[Supercheck] Test page: on-call works", text: expect.stringMatching(/Nothing is broken, and there is nothing to\s+acknowledge/) });
  });

  it("tells someone their shift was removed, naming the schedule and time, and cancels when they are on call or the time is over", async () => {
    await client`DELETE FROM on_call_overrides`;
    const from = new Date(Date.now() - 3_600_000);
    const to = new Date(Date.now() + 3_600_000);
    expect(await send({ kind: "removed", userId: owner, scheduleId: schedule, shiftStartsAt: from, shiftEndsAt: to })).toBe("sent");
    const mail = mockSend.mock.calls[0]![0];
    expect(mail.subject).toBe("[Supercheck] Your on-call shift changed");
    expect(mail.text).toContain("Primary");
    expect(mail.text.replace(/,/g, "")).toContain(atBerlin(to).replace(/,/g, ""));

    mockSend.mockClear();
    await cover(owner, "1 hour", "5 hours");
    expect(await send({
      kind: "removed", userId: owner, scheduleId: schedule,
      shiftStartsAt: new Date(Date.now() + 2 * 3_600_000), shiftEndsAt: new Date(Date.now() + 4 * 3_600_000),
    })).toBe("cancelled");

    await client`DELETE FROM on_call_overrides`;
    expect(await send({
      kind: "removed", userId: owner, scheduleId: schedule,
      shiftStartsAt: new Date(Date.now() - 3 * 3_600_000), shiftEndsAt: new Date(Date.now() - 3_600_000),
    })).toBe("cancelled");
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("tells someone whose access ended, without the schedule's name once they cannot open it", async () => {
    await client`DELETE FROM on_call_overrides`;
    await cover(outsider, "-1 hour", "5 hours");
    const lost = { kind: "removed" as const, userId: outsider, scheduleId: schedule, shiftStartsAt: new Date(Date.now() - 1000) };
    const mail = () => mockSend.mock.calls.at(-1)![0];
    expect(await send(lost)).toBe("sent");
    expect(mail()).toMatchObject({ to: "outsider@example.test", subject: "[Supercheck] You are no longer on call", text: expect.stringContaining("no longer on call for one of your schedules") });
    expect(mail().text + mail().html).not.toContain("Primary");

    const membership = randomUUID();
    await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${membership}, ${org}, ${outsider}, 'project_editor', now())`;
    expect(await send(lost)).toBe("sent");
    expect(mail().text).not.toContain("Primary");
    await client`UPDATE member SET role = 'project_viewer' WHERE id = ${membership}`;
    expect(await send(lost)).toBe("sent");
    expect(mail().text).toContain("no longer on call for Primary");
    // They have their access back.
    await client`UPDATE member SET role = 'org_admin' WHERE id = ${membership}`;
    expect(await send(lost)).toBe("cancelled");
    await client`DELETE FROM member WHERE id = ${membership}`;

    expect(mockSend).toHaveBeenCalledTimes(3);
    await client`UPDATE "user" SET banned = true WHERE id = ${outsider}`;
    expect(await send(lost)).toBe("failed");
    await client`UPDATE "user" SET banned = false WHERE id = ${outsider}`;
    // Written before their access ended: not for them any more.
    expect(await send({ ...lost, shiftEndsAt: new Date(Date.now() + 4 * 3_600_000) })).toBe("failed");
    expect(await send({ ...lost, kind: "shift" })).toBe("failed");
    expect(mockSend).toHaveBeenCalledTimes(3);
  });

  it("names the projects to someone who takes over only some of a schedule, and cancels when they do not", async () => {
    const [second, helper, later, policy] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await client`DELETE FROM on_call_overrides`;
    await client`INSERT INTO projects (id, organization_id, name) VALUES (${second}, ${org}, 'Payments')`;
    await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${helper}, 'helper', 'helper@example.test', true, now(), now())`;
    await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${helper}, 'project_editor', now())`;
    await client`INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (${randomUUID()}, ${second}, ${helper}, 'project_editor', now())`;
    await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps) VALUES (${policy}, ${org}, ${second}, 'Payments', ${JSON.stringify([{ targetType: "schedule", targetId: schedule, waitMinutes: 5 }])}::text::jsonb)`;
    const taken = { kind: "shift" as const, projectId: second, userId: helper, scheduleId: schedule, shiftStartsAt: new Date(), shiftEndsAt: new Date(Date.now() + 3_600_000) };
    try {
      expect(await send(taken)).toBe("cancelled");
      expect(mockSend).not.toHaveBeenCalled();
      await cover(helper, "-1 hour", "5 hours");
      expect(await send(taken)).toBe("sent");
      expect(mockSend.mock.calls[0]![0]).toMatchObject({ to: "helper@example.test", subject: "[Supercheck] You are on call now", text: expect.stringContaining("You are on call for Primary in Payments until") });
      // For both projects, with the end of each: someone who can only be paged for Payments covers later there.
      await client`INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (${randomUUID()}, ${project}, ${helper}, 'project_editor', now())`;
      await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${later}, 'later', 'later@example.test', true, now(), now())`;
      await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${later}, 'project_editor', now())`;
      await client`INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (${randomUUID()}, ${second}, ${later}, 'project_editor', now())`;
      await client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at) VALUES (${randomUUID()}, ${schedule}, ${later}, now() + interval '1 hour', now() + interval '6 hours')`;
      expect(await send(taken)).toBe("sent");
      const places = /for Primary in (.*?), because/.exec(mockSend.mock.calls[1]![0].text.replace(/\s+/g, " "))![1]!.split("; ").map((place) => place.split(" until "));
      expect(places.map(([name]) => name).sort()).toEqual(["Payments", "p"]);
      expect(places[0]![1]).not.toBe(places[1]![1]);
    } finally {
      await client`DELETE FROM on_call_overrides`;
      await client`DELETE FROM projects WHERE id = ${second}`;
      await client`DELETE FROM "user" WHERE id IN (${helper}, ${later})`;
    }
  });

  it("tells nobody their shift was removed while another project still pages them", async () => {
    const [second, helper, other, policy] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await client`INSERT INTO projects (id, organization_id, name) VALUES (${second}, ${org}, 'Payments')`;
    await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${helper}, 'helper', 'helper@example.test', true, now(), now())`;
    await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${helper}, 'project_editor', now())`;
    await client`INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (${randomUUID()}, ${second}, ${helper}, 'project_editor', now())`;
    await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps) VALUES (${policy}, ${org}, ${second}, 'Payments', ${JSON.stringify([{ targetType: "schedule", targetId: schedule, waitMinutes: 5 }])}::text::jsonb)`;
    await client`INSERT INTO on_call_schedule_members (id, schedule_id, user_id, position) VALUES (${randomUUID()}, ${schedule}, ${owner}, 0)`;
    const removed = { kind: "removed" as const, userId: owner, scheduleId: schedule, shiftStartsAt: new Date(), shiftEndsAt: new Date(Date.now() + 3_600_000) };
    try {
      // The helper covers everything, but can be paged only for Payments.
      await cover(helper, "-1 hour", "5 hours");
      expect(await send(removed)).toBe("cancelled");
      // The helper follows the owner here, and only for Payments: the owner's time has no end, as they go on for the other project.
      await cover(helper, "1 hour", "5 hours");
      expect(await send({ kind: "shift", userId: owner, scheduleId: schedule })).toBe("sent");
      expect(mockSend.mock.calls.at(-1)![0].text).not.toContain("until");
      // Off for Payments for an hour, then for the other project: never off for both, so again no end.
      await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${other}, 'other', 'other@example.test', true, now(), now())`;
      await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${other}, 'project_editor', now())`;
      await client`INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (${randomUUID()}, ${project}, ${other}, 'project_editor', now())`;
      await cover(helper, "1 hour", "2 hours");
      await client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at) VALUES (${randomUUID()}, ${schedule}, ${other}, now() + interval '2 hours', now() + interval '3 hours')`;
      expect(await send({ kind: "shift", userId: owner, scheduleId: schedule })).toBe("sent");
      expect(mockSend.mock.calls.at(-1)![0].text).not.toContain("until");
      await client`DELETE FROM on_call_overrides`;
      await cover(helper, "-1 hour", "5 hours");
      await client`INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (${randomUUID()}, ${project}, ${helper}, 'project_editor', now())`;
      expect(await send(removed)).toBe("sent");
    } finally {
      await client`DELETE FROM on_call_overrides`;
      await client`DELETE FROM on_call_schedule_members`;
      await client`DELETE FROM projects WHERE id = ${second}`;
      await client`DELETE FROM "user" WHERE id IN (${helper}, ${other})`;
    }
  });

  it("says a removed shift ends where the person's next own time begins", async () => {
    await client`DELETE FROM on_call_overrides`;
    await cover(owner, "50 hours", "60 hours");
    expect(await send({ kind: "removed", userId: owner, scheduleId: schedule, shiftStartsAt: new Date(Date.now() + 2 * 3_600_000), shiftEndsAt: new Date(Date.now() + 200 * 3_600_000) })).toBe("sent");
    const text = mockSend.mock.calls[0]![0].text.replace(/,/g, "");
    expect(text).toContain(inBerlin(50).replace(/,/g, ""));
    expect(text).not.toContain(inBerlin(200).replace(/,/g, ""));
  });

  it("titles an upcoming notice for a shift planned days ahead as new, and cancels it when the cover is gone", async () => {
    await client`DELETE FROM on_call_overrides`;
    await cover(owner, "5 days", "6 days");
    const planned = new Date(Date.now() + 5 * 86_400_000 + 60_000);
    const values = { kind: "upcoming" as const, userId: owner, scheduleId: schedule, shiftStartsAt: planned, shiftEndsAt: new Date(planned.getTime() + 86_400_000) };
    expect(await send(values)).toBe("sent");
    expect(mockSend.mock.calls[0]![0]).toMatchObject({
      subject: "[Supercheck] You have a new on-call shift",
      text: expect.stringContaining("on call for Primary from"),
    });

    mockSend.mockClear();
    await client`DELETE FROM on_call_overrides`;
    expect(await send(values)).toBe("cancelled");
    expect(mockSend).not.toHaveBeenCalled();
  });
});
