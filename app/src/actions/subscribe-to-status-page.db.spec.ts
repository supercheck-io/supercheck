/** @jest-environment node */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));
jest.mock("@/lib/status-page-subscription-rate-limit", () => ({ allowStatusPageSubscription: jest.fn(async () => true) }));
jest.mock("next/headers", () => ({ headers: jest.fn(async () => new Headers()) }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/email-service", () => ({ EmailService: { getInstance: () => ({ sendEmail: jest.fn(async () => ({ success: true })) }) } }));
jest.mock("@/lib/email-renderer", () => ({ renderStatusPageVerificationEmail: jest.fn(async () => ({ subject: "s", text: "t", html: "h" })) }));
jest.mock("@/lib/incident-notifications/webhook-verification", () => ({ sendWebhookChallenge: jest.fn(async () => ({ verified: true })) }));
import { subscribeToStatusPage } from "./subscribe-to-status-page";

const execFileAsync = promisify(execFile);
const name = `subscribe_scope_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let pageId: string;
let componentId: string;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  process.env.SELF_HOSTED = "true";
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../..");
  await execFileAsync(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });

  const [organization] = await mockDatabase.insert(schema.organization).values({ name: "Test", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: organization.id, name: "Project" }).returning();
  const [page] = await mockDatabase
    .insert(schema.statusPages)
    .values({
      organizationId: organization.id,
      projectId: project.id,
      name: "Status",
      subdomain: randomUUID().replaceAll("-", ""),
      status: "published",
      allowPageSubscribers: true,
      allowEmailSubscribers: true,
      allowWebhookSubscribers: true,
    })
    .returning();
  pageId = page.id;
  const [component] = await mockDatabase.insert(schema.statusPageComponents).values({ statusPageId: page.id, name: "API", showcase: true }).returning();
  componentId = component.id;
}, 100000);

afterAll(async () => {
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

const subscribers = () => mockDatabase.select().from(schema.statusPageSubscribers).where(eq(schema.statusPageSubscribers.statusPageId, pageId));
const scoped = { subscribeToAllComponents: false, selectedComponentIds: [] as string[], subscribeToAllIncidents: false };

it("saves an email subscriber and its component scope together", async () => {
  const result = await subscribeToStatusPage({ statusPageId: pageId, subscriptionMode: "email", email: "ok@example.com", ...scoped, selectedComponentIds: [componentId] });
  expect(result.success).toBe(true);
  const [row] = (await subscribers()).filter((s) => s.email === "ok@example.com");
  const scope = await mockDatabase.select().from(schema.statusPageComponentSubscriptions).where(eq(schema.statusPageComponentSubscriptions.subscriberId, row.id));
  expect(scope.map((s) => s.componentId)).toEqual([componentId]);
});

describe("when the scope write fails", () => {
  beforeAll(async () => {
    await client.unsafe(`
      CREATE FUNCTION fail_scope() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'scope write failed'; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER fail_scope BEFORE INSERT ON status_page_component_subscriptions FOR EACH ROW EXECUTE FUNCTION fail_scope();
    `);
  });
  afterAll(async () => {
    await client.unsafe(`DROP TRIGGER fail_scope ON status_page_component_subscriptions; DROP FUNCTION fail_scope();`);
  });

  it("leaves no email subscriber behind, so nobody is subscribed to everything", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    const result = await subscribeToStatusPage({ statusPageId: pageId, subscriptionMode: "email", email: "fail@example.com", ...scoped, selectedComponentIds: [componentId] });
    expect(result.success).toBe(false);
    // The same request succeeds without the trigger (first test), so the scope write is what failed.
    expect((await subscribers()).filter((s) => s.email === "fail@example.com")).toHaveLength(0);
  });

  it("leaves no webhook subscriber behind either", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    const result = await subscribeToStatusPage({ statusPageId: pageId, subscriptionMode: "webhook", endpoint: "https://hooks.example.com/fail", ...scoped, selectedComponentIds: [componentId] });
    expect(result.success).toBe(false);
    expect((await subscribers()).filter((s) => s.endpoint === "https://hooks.example.com/fail")).toHaveLength(0);
  });
});
