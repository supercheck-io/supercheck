/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`). What the app is told when the read of the organizations fails.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "@/db/schema";

type Database = ReturnType<typeof drizzle<typeof schema>>;
let mockDatabase: Database;
/** A server that is not there: its queries fail the way a dropped connection does. */
let mockGone: Database;
let mockLost = false;
jest.mock("@/utils/db", () => ({
  get db() {
    return new Proxy(mockDatabase, {
      get: (target, key) => key !== "select" ? Reflect.get(target, key)
        // Only the read of the person's organizations is lost.
        : (fields?: Record<string, unknown>) => (mockLost && fields && "memberRole" in fields ? mockGone : target).select(fields as never),
    });
  },
}));
let mockUser: string;
jest.mock("@/utils/auth", () => ({ auth: { api: {} } }));
jest.mock("@/lib/mobile/device", () => ({ requireMobileDevice: async () => ({ user: { id: mockUser }, device: {} }), deviceForApp: () => ({}) }));
jest.mock("@/lib/sre/lapsed-org-gate", () => ({ lapsedWriteBlock: async () => null }));

import { GET as getAlerts } from "../alerts/route";
import { GET as getMe } from "./route";

const name = `mobile_me_outage_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let gone: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../../../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot, env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" }, timeout: 90_000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
  gone = postgres("postgres://nobody@127.0.0.1:1/none", { max: 1 });
  mockGone = drizzle(gone, { schema });

  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Shop", createdAt: new Date() }).returning();
  const [person] = await mockDatabase.insert(schema.user).values({ name: "Maya", email: `${randomUUID()}@example.com` }).returning();
  await mockDatabase.insert(schema.member).values({ organizationId: org!.id, userId: person!.id, role: "org_owner", createdAt: new Date() });
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org!.id, name: "Storefront" }).returning();
  await mockDatabase.insert(schema.mobileAlerts).values({ userId: person!.id, projectId: project!.id, kind: "incident", event: "opened", targetId: randomUUID(), title: "Checkout is down", body: "SEV1", dedupeKey: randomUUID() } as never);
  mockUser = person!.id;
}, 100_000);

afterAll(async () => {
  await gone?.end({ timeout: 1 });
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

beforeEach(() => { mockLost = false; jest.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

it.each([["projects", getMe], ["alerts", getAlerts]] as const)("lists the person's %s", async (key, get) => {
  const response = await get();
  expect(response.status).toBe(200);
  expect((await response.json())[key]).toHaveLength(1);
});

// An empty list is an answer: the app replaces what it shows with "No project yet" or "No alerts". A failure keeps it and is tried again.
it.each([["projects", getMe], ["alerts", getAlerts]] as const)("says that the %s could not be read instead of that there are none", async (_key, get) => {
  mockLost = true;
  const response = await get();
  expect({ status: response.status, body: await response.json() }).toEqual({ status: 500, body: { error: expect.any(String) } });
});
