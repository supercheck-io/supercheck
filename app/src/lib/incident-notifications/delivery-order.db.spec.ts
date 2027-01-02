/** @jest-environment node */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq, inArray } from "drizzle-orm";
import type { Queue } from "bullmq";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));
jest.mock("./send-incident-notifications", () => ({ sendIncidentNotifications: jest.fn() }));
jest.mock("./send-webhook-notifications", () => ({ sendWebhookNotifications: jest.fn() }));
jest.mock("./send-slack-notifications", () => ({ sendSlackNotifications: jest.fn() }));
const mockEmail = jest.fn();
jest.mock("@/lib/email-service", () => ({ EmailService: { getInstance: () => ({ sendEmail: (...args: unknown[]) => mockEmail(...args) }) } }));
import { notifyStatusPageClosed } from "./notify-status-page-closed";
import { enqueuePendingDeliveries, MAX_QUEUED_DELIVERIES } from "./delivery-worker";

const name = `delivery_order_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

/** A published page with `count` email subscribers and one incident that notifies them. */
async function postIncident(count: number) {
  const [organization] = await mockDatabase.insert(schema.organization).values({ name: "Test", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: organization.id, name: "Project" }).returning();
  const [page] = await mockDatabase.insert(schema.statusPages)
    .values({ organizationId: organization.id, projectId: project.id, name: "Page", subdomain: randomUUID(), status: "published", allowEmailSubscribers: true })
    .returning();
  if (count) await mockDatabase.insert(schema.statusPageSubscribers).values(
    Array.from({ length: count }, (_, i) => ({ statusPageId: page.id, email: `s${i}@example.com`, mode: "email" as const, verifiedAt: new Date() })),
  );
  const [incident] = await mockDatabase.insert(schema.incidents).values({ statusPageId: page.id, name: "Outage", status: "investigating" }).returning();
  const [update] = await mockDatabase.insert(schema.incidentUpdates).values({ incidentId: incident.id, status: "investigating", body: "We are looking into it." }).returning();
  const [event] = await mockDatabase.insert(schema.statusPageNotificationEvents).values({ incidentId: incident.id, updateId: update.id }).returning();
  return event.id;
}

const deliveries = schema.statusPageNotificationDeliveries;

/** Runs one tick with `counts` already queued and returns what it added, in the order BullMQ runs it. */
async function tick(counts: Record<string, number> = {}) {
  const added: { id: string; priority?: number }[] = [];
  const queue = {
    getJob: async () => undefined,
    getJobCounts: async () => counts,
    add: async (_name: string, data: { deliveryId: string }, options: { priority?: number }) => void added.push({ id: data.deliveryId, priority: options.priority }),
  } as unknown as Queue;
  await enqueuePendingDeliveries(queue);
  const rows = await mockDatabase.select({ id: deliveries.id, eventId: deliveries.eventId }).from(deliveries).where(inArray(deliveries.id, added.map((job) => job.id)));
  const eventOf = new Map(rows.map((row) => [row.id, row.eventId]));
  return added.map((job) => ({ ...job, eventId: eventOf.get(job.id)! }));
}

it("lets a small page go out beside a large one instead of after it", async () => {
  const large = await postIncident(MAX_QUEUED_DELIVERIES + 200);
  const small = await postIncident(3);

  const first = await tick();

  expect(first).toHaveLength(MAX_QUEUED_DELIVERIES);
  // Its three subscribers are among the first six sent.
  expect(first.slice(0, 6).filter((job) => job.eventId === small)).toHaveLength(3);
  // One shared priority: behind the tick, which has none, and otherwise first in, first out.
  expect(new Set(first.map((job) => job.priority))).toEqual(new Set([1]));

  // The queue stays short, so a page that posts now waits for what is queued and not for the rest of the large page.
  expect(await tick({ prioritized: MAX_QUEUED_DELIVERIES })).toHaveLength(0);
  const next = await postIncident(1);
  const second = await tick({ prioritized: 100, waiting: 50 });
  expect(second[0]).toMatchObject({ eventId: next });
  expect(second.filter((job) => job.eventId === large)).toHaveLength(203);

  // Every delivery was queued exactly once.
  const all = await mockDatabase.select({ id: deliveries.id }).from(deliveries).where(eq(deliveries.status, "pending"));
  expect(new Set([...first, ...second].map((job) => job.id)).size).toBe(all.length);
  expect(first.length + second.length).toBe(all.length);
});

it("picks deliveries quickly before the table statistics know about them", async () => {
  await mockDatabase.delete(deliveries);
  // As in production between incidents: many sent rows, nothing pending.
  const sent = await postIncident(5000);
  await tick();
  await mockDatabase.update(deliveries).set({ status: "delivered" }).where(eq(deliveries.eventId, sent));
  await client`alter table status_page_notification_deliveries set (autovacuum_enabled = false)`;
  await client`vacuum analyze status_page_notification_deliveries`;
  await postIncident(5000);

  const started = Date.now();
  expect(await tick()).toHaveLength(MAX_QUEUED_DELIVERIES);
  // About 1 s, most of it inserting the rows. A query that joins the pending rows to themselves takes longer than this limit.
  expect(Date.now() - started).toBeLessThan(8000);
}, 60000);

it("does not send the closing message to someone who unsubscribed while it was going out", async () => {
  const event = await postIncident(3);
  const [{ pageId }] = await mockDatabase.select({ pageId: schema.incidents.statusPageId }).from(schema.statusPageNotificationEvents)
    .innerJoin(schema.incidents, eq(schema.incidents.id, schema.statusPageNotificationEvents.incidentId)).where(eq(schema.statusPageNotificationEvents.id, event));
  const subscribers = schema.statusPageSubscribers;
  const sentTo: string[] = [];
  const env = process.env.SECRET_ENCRYPTION_KEY;
  process.env.SECRET_ENCRYPTION_KEY = "a".repeat(64);
  const log = jest.spyOn(console, "log").mockImplementation(() => {});
  mockEmail.mockImplementation(async ({ to }: { to: string }) => {
    sentTo.push(to);
    // The other two are still waiting: one of them leaves now.
    if (sentTo.length === 1) {
      const [next] = await mockDatabase.select({ id: subscribers.id, email: subscribers.email }).from(subscribers).where(eq(subscribers.statusPageId, pageId)).then((rows) => rows.filter((row) => row.email !== to));
      await mockDatabase.update(subscribers).set({ purgeAt: new Date(Date.now() + 86_400_000) }).where(eq(subscribers.id, next.id));
      left = next.email;
    }
    return { success: true };
  });
  let left: string | null = null;
  await mockDatabase.update(schema.statusPages).set({ status: "draft" }).where(eq(schema.statusPages.id, pageId));
  try {
    await notifyStatusPageClosed(pageId);
  } finally {
    log.mockRestore();
    process.env.SECRET_ENCRYPTION_KEY = env;
  }
  expect(sentTo).toHaveLength(2);
  expect(sentTo).not.toContain(left);
});

it("stops the closing message when the page is published again while it is going out", async () => {
  const event = await postIncident(3);
  const [{ pageId }] = await mockDatabase.select({ pageId: schema.incidents.statusPageId }).from(schema.statusPageNotificationEvents)
    .innerJoin(schema.incidents, eq(schema.incidents.id, schema.statusPageNotificationEvents.incidentId)).where(eq(schema.statusPageNotificationEvents.id, event));
  const setStatus = (status: "draft" | "published") => mockDatabase.update(schema.statusPages).set({ status }).where(eq(schema.statusPages.id, pageId));
  await setStatus("draft");
  const env = process.env.SECRET_ENCRYPTION_KEY;
  process.env.SECRET_ENCRYPTION_KEY = "a".repeat(64);
  const log = jest.spyOn(console, "log").mockImplementation(() => {});
  mockEmail.mockReset().mockImplementation(async () => {
    await setStatus("published");
    return { success: true };
  });
  try {
    await notifyStatusPageClosed(pageId);
  } finally {
    log.mockRestore();
    process.env.SECRET_ENCRYPTION_KEY = env;
  }
  expect(mockEmail).toHaveBeenCalledTimes(1);
});

it("orders notices by when they were written, not by when their transaction began", async () => {
  const eventId = await postIncident(0);
  const [{ incidentId }] = await mockDatabase.select({ incidentId: schema.statusPageNotificationEvents.incidentId }).from(schema.statusPageNotificationEvents).where(eq(schema.statusPageNotificationEvents.id, eventId));
  const add = async (tx: Pick<typeof mockDatabase, "insert">, body: string) => {
    const [update] = await tx.insert(schema.incidentUpdates).values({ incidentId, status: "monitoring", body }).returning();
    const [event] = await tx.insert(schema.statusPageNotificationEvents).values({ incidentId, updateId: update.id }).returning();
    return event.createdAt.getTime();
  };
  const [late, early] = await mockDatabase.transaction(async (waiting) => {
    await waiting.select({ id: schema.incidents.id }).from(schema.incidents).limit(1);
    // Someone else posts while this one waits for the incident.
    const first = await add(mockDatabase, "first");
    return [await add(waiting, "second"), first];
  });
  expect(late).toBeGreaterThan(early);
});
