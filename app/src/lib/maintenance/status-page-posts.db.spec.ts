/** @jest-environment node */
// CI-only: needs TEST_DATABASE_URL (run with `npm run test:db`).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";
import { v7 as uuidv7 } from "uuid";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ checkMaintenanceWriteRateLimit: jest.fn(async () => ({ allowed: true, remaining: 10 })) }));
jest.mock("@/lib/api-key-rate-limiter", () => ({ apiKeyRateLimiter: { checkAndIncrement: jest.fn(async () => ({ allowed: true })) } }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/utils/auth", () => ({ auth: {} }));
jest.mock("@/lib/status-page-incident-core", () => {
  const actual = jest.requireActual<typeof import("@/lib/status-page-incident-core")>("@/lib/status-page-incident-core");
  return { ...actual, insertStatusPageIncident: jest.fn(actual.insertStatusPageIncident) };
});

import { publishMaintenanceOccurrences, publishSeries, sendMaintenanceReminders } from "./status-page-posts";
import { createStatusPageIncident, insertStatusPageIncident } from "@/lib/status-page-incident-core";
import { reconcileStatusPages } from "@/lib/status-page-reconciliation";
import { advanceMaintenanceWindows, cancelMaintenanceWindow, createMaintenanceWindow, deleteMaintenanceWindow, getMaintenanceWindow, updateMaintenanceWindow } from "./windows";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `maintenance_posts_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

const org = uuidv7();
const project = uuidv7();
const user = uuidv7();
const monA = uuidv7();
const admin = { userId: user, organizationId: org, orgPendingDeletion: false, project: { id: project, userRole: "project_admin" } };

const MIN = 60_000;
const HOUR = 60 * MIN;
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const hm = (d: Date) => d.toISOString().slice(11, 16);
/** A UTC daily series whose first occurrence starts `offsetMin` from now. */
const daily = (offsetMin: number, extra: Record<string, unknown> = {}) => {
  const start = new Date(Math.ceil((Date.now() + offsetMin * MIN) / MIN) * MIN);
  return { title: "Nightly deploy", scope: "monitors" as const, targets: { monitorIds: [monA] }, recurrence: "daily" as const, timezone: "UTC", localStartTime: hm(start), durationMinutes: 60, startsOn: ymd(start), ...extra };
};

let pageId: string;
let componentId: string;
const pages = () => [{ statusPageId: pageId, componentIds: [componentId] }];
const posts = (windowId: string) => client`SELECT id, status, scheduled_for, created_at, deliver_notifications, scheduled_remind_prior, reminder_intervals FROM incidents WHERE maintenance_window_id = ${windowId} ORDER BY scheduled_for`;
const reminderUpdates = (incidentId: string) => client`SELECT body, status, deliver_notifications FROM incident_updates WHERE incident_id = ${incidentId} AND body LIKE 'Reminder:%'`;
const events = (incidentId: string) => client`SELECT id FROM status_page_notification_events WHERE incident_id = ${incidentId}`;

async function seriesOn(offsetMin: number, extra: Record<string, unknown> = {}) {
  const created = await createMaintenanceWindow(admin, daily(offsetMin, { statusPages: pages(), ...extra }), "api");
  if (!created.ok) throw new Error(created.error);
  return created.window;
}
/** Moves a post as if it had been made `ago` ms ago, so a lead time can count as having been ahead at post time. */
const backdate = (incidentId: string, ago: number) => client`UPDATE incidents SET created_at = now() - ${ago / 1000} * interval '1 second', updated_at = now() - ${ago / 1000} * interval '1 second' WHERE id = ${incidentId}`;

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
  client = postgres(url.toString(), { max: 2, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
  await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, 'o', ${org}, now())`;
  await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${project}, ${org}, 'p', ${project})`;
  await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${user}, 'u', 'u@example.com', true, now(), now())`;
  await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target) VALUES (${monA}, ${org}, ${project}, 'A', 'http_request', 'https://example.com/a')`;
  const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
  pageId = page!.id;
  const [component] = await client`INSERT INTO status_page_components (id, status_page_id, name) VALUES (uuidv7(), ${pageId}, 'C') RETURNING id`;
  componentId = component!.id;
});

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

afterEach(async () => {
  await client`DELETE FROM maintenance_windows`;
  await client`DELETE FROM incidents`;
});

describe("publishing a recurring window to a status page", () => {
  it("posts the first occurrence at create and stores the pages for later occurrences", async () => {
    const window = await seriesOn(180, { notifySubscribers: true });
    const [post] = await posts(window.id);
    expect(post).toMatchObject({ status: "scheduled", deliver_notifications: true, scheduled_remind_prior: true, reminder_intervals: "[24,1]" });
    expect(new Date(post!.scheduled_for).getTime()).toBe(window.occurrenceStartsAt!.getTime());
    const [config] = await client`SELECT status_page_id, component_ids, notify_subscribers FROM maintenance_window_status_pages WHERE window_id = ${window.id}`;
    expect(config).toMatchObject({ status_page_id: pageId, component_ids: [componentId], notify_subscribers: true });
  });

  it("follows a notify change made while the pages of a new series are being posted", async () => {
    const [{ id: secondPage }] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S4', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id` as unknown as [{ id: string }];
    try {
      const [component] = await client`INSERT INTO status_page_components (id, status_page_id, name) VALUES (uuidv7(), ${secondPage}, 'C') RETURNING id`;
      const { insertStatusPageIncident: insert } = jest.requireActual<typeof import("@/lib/status-page-incident-core")>("@/lib/status-page-incident-core");
      jest.mocked(insertStatusPageIncident).mockImplementationOnce(async (...args) => {
        const [, , , input] = args;
        await client`UPDATE maintenance_window_status_pages SET notify_subscribers = false WHERE status_page_id <> ${input.statusPageId}`;
        return insert(...args);
      });
      const window = await seriesOn(180, { notifySubscribers: true, statusPages: [...pages(), { statusPageId: secondPage, componentIds: [component!.id] }] });
      expect((await posts(window.id)).map((post) => post.deliver_notifications).sort()).toEqual([false, true]);
    } finally {
      await client`DELETE FROM status_pages WHERE id = ${secondPage}`;
    }
  });

  it("posts nothing for an occurrence that ended before it could be posted", async () => {
    const window = await seriesOn(180, { notifySubscribers: true });
    await client`DELETE FROM incidents`;
    await client`UPDATE maintenance_window_status_pages SET posted_occurrence_starts_at = NULL WHERE window_id = ${window.id}`;
    await client`UPDATE maintenance_windows SET occurrence_starts_at = date_trunc('second', now()) - interval '61 minutes', occurrence_ends_at = date_trunc('second', now()) - interval '1 minute' WHERE id = ${window.id}`;
    expect(await publishSeries(window.id)).toBe(false);
    expect(await posts(window.id)).toHaveLength(0);
  });

  it("lets a series move to the time of another one that lacks one of its pages, also when no post is open there", async () => {
    const [second] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S5', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    try {
      const [component] = await client`INSERT INTO status_page_components (id, status_page_id, name) VALUES (uuidv7(), ${second!.id}, 'C') RETURNING id`;
      const first = await seriesOn(180);
      const wider = await seriesOn(600, { statusPages: [...pages(), { statusPageId: second!.id, componentIds: [component!.id] }] });
      await client`UPDATE incidents SET status = 'resolved' WHERE maintenance_window_id = ${first.id} OR status_page_id = ${second!.id}`;
      expect(await updateMaintenanceWindow(admin, wider.id, { startsOn: ymd(first.occurrenceStartsAt!), localStartTime: hm(first.occurrenceStartsAt!) })).toMatchObject({ ok: true });
    } finally {
      await client`DELETE FROM status_pages WHERE id = ${second!.id}`;
    }
  });

  it("rejects the same status page listed twice instead of failing after the window is created", async () => {
    const result = await createMaintenanceWindow(admin, daily(180, { statusPages: [...pages(), ...pages()] }), "api");
    expect(result).toMatchObject({ ok: false, code: "invalid" });
    expect(await client`SELECT id FROM maintenance_windows`).toHaveLength(0);
  });

  it("posts each later occurrence exactly once, however often the tick runs", async () => {
    const window = await seriesOn(180);
    expect(await publishMaintenanceOccurrences()).toBe(0);
    // The occurrence is over: the advance tick moves the window to tomorrow's, and the publish tick posts it.
    const later = new Date(window.occurrenceEndsAt!.getTime() + 11 * MIN);
    expect(await advanceMaintenanceWindows(later)).toBe(1);
    expect(await publishMaintenanceOccurrences(later)).toBe(1);
    // Replicas ticking together, and a restart, add nothing.
    await Promise.all([publishMaintenanceOccurrences(later), publishMaintenanceOccurrences(later)]);
    expect(await publishMaintenanceOccurrences(later)).toBe(0);
    const all = await posts(window.id);
    expect(all).toHaveLength(2);
    expect(new Set(all.map((post) => new Date(post.scheduled_for).getTime())).size).toBe(2);
  });

  it("drops deleted components and skips the page when none remain", async () => {
    const window = await seriesOn(180);
    await client`DELETE FROM status_page_components WHERE id = ${componentId}`;
    const [{ id }] = await client`INSERT INTO status_page_components (id, status_page_id, name) VALUES (uuidv7(), ${pageId}, 'C2') RETURNING id`;
    const later = new Date(window.occurrenceEndsAt!.getTime() + 11 * MIN);
    await advanceMaintenanceWindows(later);
    // Neither saved component exists any more (C2 was never saved): nothing is posted, and nothing throws.
    expect(await publishMaintenanceOccurrences(later)).toBe(0);
    await client`UPDATE maintenance_window_status_pages SET component_ids = ARRAY[${id}]::uuid[] WHERE window_id = ${window.id}`;
    expect(await publishMaintenanceOccurrences(later)).toBe(1);
    await client`INSERT INTO status_page_components (id, status_page_id, name) VALUES (${componentId}, ${pageId}, 'C') ON CONFLICT DO NOTHING`;
  });

  it("stops posting once the series is cancelled", async () => {
    const window = await seriesOn(180);
    await client`UPDATE maintenance_windows SET cancelled_at = now() WHERE id = ${window.id}`;
    expect(await publishMaintenanceOccurrences(new Date(Date.now() + 30 * HOUR))).toBe(0);
  });

  it("keeps its repeat setting once published and follows a notify change between occurrences", async () => {
    const window = await seriesOn(180);
    await client`UPDATE incidents SET status = 'resolved' WHERE maintenance_window_id = ${window.id}`;
    expect(await updateMaintenanceWindow(admin, window.id, { recurrence: "weekly", weekdays: [1] }, "api")).toMatchObject({ ok: false, code: "invalid" });
    // Between occurrences no post is open, yet the window is still on a status page: MCP may not change it.
    expect(await updateMaintenanceWindow(admin, window.id, { title: "Renamed" }, "mcp")).toMatchObject({ ok: false, code: "conflict" });
    expect(await updateMaintenanceWindow(admin, window.id, { notifySubscribers: true }, "api")).toMatchObject({ ok: true });
    const [config] = await client`SELECT notify_subscribers FROM maintenance_window_status_pages WHERE window_id = ${window.id}`;
    expect(config!.notify_subscribers).toBe(true);
  });
});

describe("an upcoming post that someone deleted or changed", () => {
  const created = () => client`SELECT id FROM status_page_notification_events WHERE is_creation`;
  /** The next occurrence is posted, once, whatever happened to this one. */
  async function expectNextPosted(windowId: string) {
    const [row] = await client`SELECT occurrence_ends_at FROM maintenance_windows WHERE id = ${windowId}`;
    const later = new Date(new Date(row!.occurrence_ends_at).getTime() + 11 * MIN);
    const before = (await posts(windowId)).length;
    expect(await advanceMaintenanceWindows(later)).toBe(1);
    expect(await publishMaintenanceOccurrences(later)).toBe(1);
    expect(await publishMaintenanceOccurrences(later)).toBe(0);
    expect(await posts(windowId)).toHaveLength(before + 1);
  }

  it("is not posted again after it was deleted", async () => {
    const window = await seriesOn(180, { notifySubscribers: true });
    await client`DELETE FROM incidents WHERE maintenance_window_id = ${window.id}`;
    expect(await publishMaintenanceOccurrences()).toBe(0);
    expect(await posts(window.id)).toHaveLength(0);
    expect(await created()).toHaveLength(0);
    await expectNextPosted(window.id);
  });

  it("is not posted again after a post made by the tick was deleted", async () => {
    const window = await seriesOn(180, { notifySubscribers: true });
    const later = new Date(window.occurrenceEndsAt!.getTime() + 11 * MIN);
    await advanceMaintenanceWindows(later);
    expect(await publishMaintenanceOccurrences(later)).toBe(1);
    await client`DELETE FROM incidents WHERE maintenance_window_id = ${window.id}`;
    expect(await publishMaintenanceOccurrences(later)).toBe(0);
    await expectNextPosted(window.id);
  });

  it("is not posted again after its own time was changed", async () => {
    const window = await seriesOn(180, { notifySubscribers: true });
    await client`UPDATE incidents SET scheduled_for = scheduled_for + interval '1 hour', scheduled_until = scheduled_until + interval '1 hour' WHERE maintenance_window_id = ${window.id}`;
    expect(await publishMaintenanceOccurrences()).toBe(0);
    expect(await posts(window.id)).toHaveLength(1);
    expect(await created()).toHaveLength(1);
    await expectNextPosted(window.id);
  });

  it("is not posted again after its status changed, which clears its times", async () => {
    const window = await seriesOn(180, { notifySubscribers: true });
    await client`UPDATE incidents SET status = 'investigating', scheduled_for = NULL, scheduled_until = NULL WHERE maintenance_window_id = ${window.id}`;
    expect(await publishMaintenanceOccurrences()).toBe(0);
    expect(await posts(window.id)).toHaveLength(1);
    expect(await created()).toHaveLength(1);
  });

  it("records a post made by an app version that did not, so deleting it later is respected", async () => {
    const window = await seriesOn(180, { notifySubscribers: true });
    await client`UPDATE maintenance_window_status_pages SET posted_occurrence_starts_at = NULL WHERE window_id = ${window.id}`;
    expect(await publishMaintenanceOccurrences()).toBe(0);
    expect(await posts(window.id)).toHaveLength(1);
    await client`DELETE FROM incidents WHERE maintenance_window_id = ${window.id}`;
    expect(await publishMaintenanceOccurrences()).toBe(0);
    expect(await posts(window.id)).toHaveLength(0);
  });

  describe.each([["before the first post", 0], ["after the first post", 1]])("when a new series stops %s", (_name, linked) => {
    let secondPage: string;
    let input: ReturnType<typeof daily>;
    let window: { id: string; occurrenceStartsAt: Date | null; occurrenceEndsAt: Date | null };
    const stop = async (): Promise<never> => { throw new Error("stopped"); };
    const perPage = async () => (await client`SELECT status_page_id, scheduled_for FROM incidents WHERE maintenance_window_id = ${window.id} ORDER BY scheduled_for`)
      .map((post) => `${post.status_page_id === pageId ? "first" : "second"} ${new Date(post.scheduled_for).toISOString()}`).sort();

    beforeEach(async () => {
      [{ id: secondPage }] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S3', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id` as unknown as [{ id: string }];
      const [component] = await client`INSERT INTO status_page_components (id, status_page_id, name) VALUES (uuidv7(), ${secondPage}, 'C') RETURNING id`;
      input = daily(180, { statusPages: [...pages(), { statusPageId: secondPage, componentIds: [component!.id] }] });
      const { insertStatusPageIncident: insert } = jest.requireActual<typeof import("@/lib/status-page-incident-core")>("@/lib/status-page-incident-core");
      jest.mocked(insertStatusPageIncident).mockImplementationOnce(linked ? insert : stop).mockImplementationOnce(stop);
      const created = await createMaintenanceWindow(admin, input, "api");
      if (!created.ok) throw new Error(created.error);
      expect(created.warning).toBe("status_page_failed");
      window = created.window;
      expect(await posts(window.id)).toHaveLength(linked);
    });
    afterEach(async () => { await client`DELETE FROM status_pages WHERE id = ${secondPage}`; });

    it("posts the missing pages at the next ticks, and then the later occurrences to every page", async () => {
      // A post is a change to the window, so its next page waits for the next tick.
      for (const posted of linked ? [1, 0] : [1, 1, 0]) expect(await publishMaintenanceOccurrences()).toBe(posted);
      const first = window.occurrenceStartsAt!.toISOString();
      expect(await perPage()).toEqual([`first ${first}`, `second ${first}`]);
      const later = new Date(window.occurrenceEndsAt!.getTime() + 11 * MIN);
      expect(await advanceMaintenanceWindows(later)).toBe(1);
      for (const posted of [1, 1, 0]) expect(await publishMaintenanceOccurrences(later)).toBe(posted);
      const next = new Date(window.occurrenceStartsAt!.getTime() + 24 * HOUR).toISOString();
      expect(await perPage()).toEqual([`first ${first}`, `first ${next}`, `second ${first}`, `second ${next}`]);
    });

    it("posts at the new time when someone moves or shortens the window first, and does not repeat a deleted post", async () => {
      const moved = new Date(window.occurrenceStartsAt!.getTime() + 10 * MIN);
      expect(await updateMaintenanceWindow(admin, window.id, { localStartTime: hm(moved), durationMinutes: 30 }, "api")).toMatchObject({ ok: true });
      await client`DELETE FROM incidents WHERE status_page_id = ${pageId}`;
      for (const posted of linked ? [1, 0] : [1, 1, 0]) expect(await publishMaintenanceOccurrences()).toBe(posted);
      expect(await perPage()).toEqual([...(linked ? [] : [`first ${moved.toISOString()}`]), `second ${moved.toISOString()}`]);
    });

    it("refuses the same series again, which would post everything twice", async () => {
      expect(await createMaintenanceWindow(admin, input, "api")).toMatchObject({ ok: false, code: "conflict" });
    });
  });

  it("stays deleted when the window then moves that occurrence, and moves with it when it is still there", async () => {
    const window = await seriesOn(180, { notifySubscribers: true });
    const move = (minutes: number) => updateMaintenanceWindow(admin, window.id, { localStartTime: hm(new Date(window.occurrenceStartsAt!.getTime() + minutes * MIN)) }, "api");
    expect(await move(10)).toMatchObject({ ok: true });
    expect(await publishMaintenanceOccurrences()).toBe(0);
    expect(await posts(window.id)).toHaveLength(1);
    await client`DELETE FROM incidents WHERE maintenance_window_id = ${window.id}`;
    expect(await move(20)).toMatchObject({ ok: true });
    expect(await publishMaintenanceOccurrences()).toBe(0);
    expect(await posts(window.id)).toHaveLength(0);
    await expectNextPosted(window.id);
  });
});

describe("published state, tenancy and the actor path", () => {
  it("reports a series as published between occurrences, when no post is open and none is listed", async () => {
    const window = await seriesOn(180);
    await client`UPDATE incidents SET status = 'resolved' WHERE maintenance_window_id = ${window.id}`;
    const got = await getMaintenanceWindow(admin, window.id);
    expect(got).toMatchObject({ ok: true, window: { published: true, statusPageIncidentIds: [] } });
    const plain = await createMaintenanceWindow(admin, daily(300), "api");
    expect(plain).toMatchObject({ ok: true, window: { published: false } });
    await client`UPDATE maintenance_windows SET cancelled_at = now() WHERE id = ${window.id}`;
    expect(await getMaintenanceWindow(admin, window.id)).toMatchObject({ ok: true, window: { published: false } });
  });

  it("skips a status page that no longer belongs to the window's project", async () => {
    const window = await seriesOn(180);
    const otherProject = uuidv7();
    await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${otherProject}, ${org}, 'q', ${otherProject})`;
    await client`UPDATE status_pages SET project_id = ${otherProject} WHERE id = ${pageId}`;
    try {
      const later = new Date(window.occurrenceEndsAt!.getTime() + 11 * MIN);
      await advanceMaintenanceWindows(later);
      expect(await publishMaintenanceOccurrences(later)).toBe(0);
      expect(await posts(window.id)).toHaveLength(1);
    } finally {
      await client`UPDATE status_pages SET project_id = ${project} WHERE id = ${pageId}`;
      await client`DELETE FROM projects WHERE id = ${otherProject}`;
    }
  });

  it("keeps the actor path writing the same rows: a scheduled post without reminders, its first update, creation event and component link", async () => {
    const start = new Date(Date.now() + 5 * HOUR);
    const result = await createStatusPageIncident(admin, {
      statusPageId: pageId, name: "Manual maintenance", status: "scheduled", scheduledFor: start, scheduledUntil: new Date(start.getTime() + HOUR),
      impact: "minor", affectedComponentIds: [componentId], componentStatus: "under_maintenance", deliverNotifications: true,
    });
    if (!result.success) throw new Error(result.message);
    const id = result.incident.id;
    const [row] = await client`SELECT status, scheduled_remind_prior, maintenance_window_id, deliver_notifications, created_by_user_id FROM incidents WHERE id = ${id}`;
    expect(row).toMatchObject({ status: "scheduled", scheduled_remind_prior: false, maintenance_window_id: null, deliver_notifications: true, created_by_user_id: user });
    expect(await client`SELECT status, created_by_user_id FROM incident_updates WHERE incident_id = ${id}`).toMatchObject([{ status: "scheduled", created_by_user_id: user }]);
    expect(await client`SELECT is_creation FROM status_page_notification_events WHERE incident_id = ${id}`).toMatchObject([{ is_creation: true }]);
    expect(await client`SELECT new_status FROM incident_components WHERE incident_id = ${id}`).toMatchObject([{ new_status: "under_maintenance" }]);
    // Never reminded: it is not a window post.
    expect(await sendMaintenanceReminders(new Date(start.getTime() - 30 * MIN))).toBe(0);
  });
});

describe("a component without monitors when its window goes away", () => {
  const componentStatus = async () => (await client`SELECT status FROM status_page_components WHERE id = ${componentId}`)[0]!.status;
  /** A series whose current occurrence, and its post, are running. */
  async function running() {
    const window = await seriesOn(180);
    await client`UPDATE maintenance_windows SET occurrence_starts_at = now() - interval '1 minute' WHERE id = ${window.id}`;
    await client`UPDATE incidents SET scheduled_for = now() - interval '1 minute' WHERE maintenance_window_id = ${window.id}`;
    await reconcileStatusPages();
    expect(await componentStatus()).toBe("under_maintenance");
    return window;
  }
  afterEach(() => client`UPDATE status_page_components SET status = 'operational' WHERE id = ${componentId}`);

  it("leaves maintenance when a running series is cancelled", async () => {
    const window = await running();
    expect(await cancelMaintenanceWindow(admin, window.id)).toMatchObject({ ok: true });
    expect(await componentStatus()).toBe("operational");
    await reconcileStatusPages();
    expect(await componentStatus()).toBe("operational");
  });

  it("leaves maintenance when a window that is over is deleted with its post still open", async () => {
    const window = await running();
    await client`UPDATE maintenance_windows SET completed_at = now() WHERE id = ${window.id}`;
    expect(await deleteMaintenanceWindow(admin, window.id)).toMatchObject({ ok: true });
    expect(await componentStatus()).toBe("operational");
  });

  it("keeps a status set by hand when an occurrence that has not started is cancelled", async () => {
    const window = await seriesOn(180);
    await client`UPDATE status_page_components SET status = 'under_maintenance' WHERE id = ${componentId}`;
    expect(await cancelMaintenanceWindow(admin, window.id)).toMatchObject({ ok: true });
    expect(await componentStatus()).toBe("under_maintenance");
  });
});

describe("maintenance reminders", () => {
  /** A notifying series posted 2 days ahead, backdated so both 24 h and 1 h leads were ahead when it was posted. */
  async function notifying(extraMinutes = 0) {
    const window = await seriesOn(2 * 24 * 60 + extraMinutes, { notifySubscribers: true });
    const [post] = await posts(window.id);
    await backdate(post!.id, 3 * 24 * HOUR);
    return { window, post: post!, start: window.occurrenceStartsAt! };
  }

  it("sends one reminder per lead time, once, across ticks", async () => {
    const { post, start } = await notifying();
    const at = (msBefore: number) => new Date(start.getTime() - msBefore);
    expect(await sendMaintenanceReminders(at(30 * HOUR))).toBe(0);
    expect(await sendMaintenanceReminders(at(23 * HOUR))).toBe(1);
    // Repeated ticks, and a second replica, send nothing more for this lead.
    await Promise.all([sendMaintenanceReminders(at(23 * HOUR)), sendMaintenanceReminders(at(22 * HOUR))]);
    expect(await sendMaintenanceReminders(at(10 * HOUR))).toBe(0);
    expect(await reminderUpdates(post.id)).toHaveLength(1);
    expect(await sendMaintenanceReminders(at(30 * MIN))).toBe(1);
    expect(await sendMaintenanceReminders(at(20 * MIN))).toBe(0);
    const updates = await reminderUpdates(post.id);
    expect(updates.map((u) => u.body)).toEqual(["Reminder: scheduled maintenance starts in 23 hours.", "Reminder: scheduled maintenance starts in 30 minutes."]);
    expect(updates.every((u) => u.status === "scheduled" && u.deliver_notifications === true)).toBe(true);
    // One subscriber event per reminder, on top of the creation event.
    expect(await events(post.id)).toHaveLength(3);
  });

  it("writes the reminder in the page's language", async () => {
    const { post, start } = await notifying();
    await client`UPDATE status_pages SET language = 'de' WHERE id = (SELECT status_page_id FROM incidents WHERE id = ${post.id})`;
    expect(await sendMaintenanceReminders(new Date(start.getTime() - 30 * MIN))).toBe(1);
    const updates = await client`SELECT body FROM incident_updates WHERE incident_id = ${post.id} ORDER BY created_at DESC LIMIT 1`;
    await client`UPDATE status_pages SET language = 'en' WHERE id = (SELECT status_page_id FROM incidents WHERE id = ${post.id})`;
    expect(updates[0]!.body).toBe("Erinnerung: Die geplante Wartung beginnt in 30 Minuten.");
  });

  it("sends only the nearest reminder after downtime", async () => {
    const { post, start } = await notifying();
    expect(await sendMaintenanceReminders(new Date(start.getTime() - 20 * MIN))).toBe(1);
    expect(await reminderUpdates(post.id)).toHaveLength(1);
    expect(await sendMaintenanceReminders(new Date(start.getTime() - 10 * MIN))).toBe(0);
    const markers = await client`SELECT lead_minutes FROM maintenance_reminders WHERE incident_id = ${post.id} ORDER BY lead_minutes`;
    expect(markers.map((m) => m.lead_minutes)).toEqual([60, 1440]);
  });

  it("skips lead times already past when the window was posted", async () => {
    const window = await seriesOn(150, { notifySubscribers: true });
    const [post] = await posts(window.id);
    const start = window.occurrenceStartsAt!;
    // Posted 2.5 h ahead: the 24 h lead was already behind, only the 1 h one counts.
    expect(await sendMaintenanceReminders(new Date(start.getTime() - 2 * HOUR))).toBe(0);
    expect(await sendMaintenanceReminders(new Date(start.getTime() - 50 * MIN))).toBe(1);
    expect(await reminderUpdates(post!.id)).toHaveLength(1);
  });

  it("does not remind subscribers of a window that does not notify them, or one that was cancelled", async () => {
    const quiet = await seriesOn(2 * 24 * 60);
    const [quietPost] = await posts(quiet.id);
    await backdate(quietPost!.id, 3 * 24 * HOUR);
    expect(await sendMaintenanceReminders(new Date(quiet.occurrenceStartsAt!.getTime() - 30 * MIN))).toBe(0);
    const { post, start } = await notifying(30);
    await client`UPDATE incidents SET status = 'resolved' WHERE id = ${post.id}`;
    expect(await sendMaintenanceReminders(new Date(start.getTime() - 30 * MIN))).toBe(0);
  });

  it("reminds again for an occurrence that was rescheduled", async () => {
    const { window, post, start } = await notifying();
    expect(await sendMaintenanceReminders(new Date(start.getTime() - 23 * HOUR))).toBe(1);
    const moved = new Date(start.getTime() + 2 * HOUR);
    await client`UPDATE incidents SET scheduled_for = ${moved.toISOString()}::timestamptz, scheduled_until = ${new Date(moved.getTime() + HOUR).toISOString()}::timestamptz WHERE id = ${post.id}`;
    await backdate(post.id, 3 * 24 * HOUR);
    expect(await sendMaintenanceReminders(new Date(moved.getTime() - 23 * HOUR))).toBe(1);
    expect(await reminderUpdates(post.id)).toHaveLength(2);
    expect(window.id).toBeTruthy();
  });
});
