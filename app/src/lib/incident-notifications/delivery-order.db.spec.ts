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
import { enqueuePendingDeliveries, MAX_DELIVERIES_PER_TICK } from "./delivery-worker";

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
  await mockDatabase.insert(schema.statusPageSubscribers).values(
    Array.from({ length: count }, (_, i) => ({ statusPageId: page.id, email: `s${i}@example.com`, mode: "email" as const, verifiedAt: new Date() })),
  );
  const [incident] = await mockDatabase.insert(schema.incidents).values({ statusPageId: page.id, name: "Outage", status: "investigating" }).returning();
  const [update] = await mockDatabase.insert(schema.incidentUpdates).values({ incidentId: incident.id, status: "investigating", body: "We are looking into it." }).returning();
  const [event] = await mockDatabase.insert(schema.statusPageNotificationEvents).values({ incidentId: incident.id, updateId: update.id }).returning();
  return event.id;
}

/** Runs one tick and returns what it queued, in the order BullMQ runs it: by priority, then as added. */
async function tick() {
  const added: { id: string; priority: number }[] = [];
  const queue = {
    getJob: async () => undefined,
    add: async (_name: string, data: { deliveryId: string }, options: { priority?: number }) => void added.push({ id: data.deliveryId, priority: options.priority ?? 0 }),
  } as unknown as Queue;
  await enqueuePendingDeliveries(queue);
  const deliveries = schema.statusPageNotificationDeliveries;
  const rows = await mockDatabase.select({ id: deliveries.id, eventId: deliveries.eventId }).from(deliveries).where(inArray(deliveries.id, added.map((job) => job.id)));
  const eventOf = new Map(rows.map((row) => [row.id, row.eventId]));
  return added.map((job) => ({ ...job, eventId: eventOf.get(job.id)! })).sort((a, b) => a.priority - b.priority);
}

it("lets a small page go out beside a large one instead of after it", async () => {
  const large = await postIncident(MAX_DELIVERIES_PER_TICK + 200);
  const small = await postIncident(3);

  const first = await tick();

  expect(first).toHaveLength(MAX_DELIVERIES_PER_TICK);
  // Its three subscribers are among the first six sent.
  expect(first.slice(0, 6).filter((job) => job.eventId === small)).toHaveLength(3);
  // The tick itself has no priority; BullMQ runs it before any delivery only while every delivery has one.
  expect(first.every((job) => job.priority >= 1)).toBe(true);

  // Nothing was sent yet. The rest of the large page lines up behind what is queued, and a new page still goes first.
  const next = await postIncident(1);
  const second = await tick();
  expect(second[0]).toMatchObject({ eventId: next, priority: 1 });
  const rest = second.filter((job) => job.eventId === large);
  expect(rest).toHaveLength(203);
  expect(Math.min(...rest.map((job) => job.priority))).toBeGreaterThan(MAX_DELIVERIES_PER_TICK - 3);

  // Every delivery was queued exactly once.
  const all = await mockDatabase.select({ id: schema.statusPageNotificationDeliveries.id }).from(schema.statusPageNotificationDeliveries).where(eq(schema.statusPageNotificationDeliveries.status, "pending"));
  expect(new Set([...first, ...second].map((job) => job.id)).size).toBe(all.length);
  expect(first.length + second.length).toBe(all.length);
});

it("keeps a delivery's turn while others in its line finish", async () => {
  const deliveries = schema.statusPageNotificationDeliveries;
  await mockDatabase.delete(deliveries);
  const large = await postIncident(MAX_DELIVERIES_PER_TICK + 200);
  const other = await postIncident(MAX_DELIVERIES_PER_TICK / 2);
  const first = await tick();
  const sent = first.filter((job) => job.priority <= 400);
  await mockDatabase.update(deliveries).set({ status: "delivered" }).where(inArray(deliveries.id, sent.map((job) => job.id)));

  const rest = (await tick()).filter((job) => job.eventId === large);

  // The other page's last 100 are still queued; newly queued ones of the large page go behind them.
  const waiting = first.filter((job) => job.eventId === other && job.priority > 400);
  expect(waiting).toHaveLength(100);
  expect(rest).toHaveLength(700);
  expect(Math.min(...rest.map((job) => job.priority))).toBeGreaterThan(Math.max(...waiting.map((job) => job.priority)));
});
