/** @jest-environment node */
// CI-only: needs TEST_DATABASE_URL (run with `npm run test:db`).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/utils/auth", () => ({ auth: { api: {} } }));
jest.mock("@/lib/session", () => ({}));
jest.mock("@/lib/rbac/middleware", () => {
  const actual = jest.requireActual<typeof import("@/lib/rbac/middleware")>("@/lib/rbac/middleware");
  return { ...actual, checkPermissionWithContext: jest.fn(actual.checkPermissionWithContext) };
});

import type { AuthContext } from "@/lib/auth-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { searchProject, type SearchType } from "./project-search";

const APP_ROOT = path.resolve(__dirname, "../..");
const databaseName = `project_search_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
type Place = { organizationId: string; projectId: string };
let here: Place, sibling: Place, elsewhere: Place;
let number = 0;
let creator: string;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.pathname = `/${databaseName}`;
  await promisify(execFile)(process.execPath, [path.join(APP_ROOT, "scripts/db-migrate.js")], {
    cwd: APP_ROOT, env: { ...process.env, DATABASE_URL: url.toString(), SELF_HOSTED: "true", NODE_ENV: "test" }, timeout: 90_000,
  });
  client = postgres(url.toString(), { max: 10, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100_000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

async function addProject(organizationId: string): Promise<Place> {
  const [row] = await mockDatabase.insert(schema.projects).values({ organizationId, name: "Project" }).returning();
  return { organizationId, projectId: row!.id };
}
async function addOrganization(): Promise<Place> {
  const [row] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  return addProject(row!.id);
}

beforeEach(async () => {
  await client`TRUNCATE organization, "user" CASCADE`;
  here = await addOrganization();
  sibling = await addProject(here.organizationId);
  elsewhere = await addOrganization();
  const [user] = await mockDatabase.insert(schema.user).values({ name: "Me", email: `${randomUUID()}@example.com` }).returning();
  creator = user!.id;
});

type Row<T extends { $inferInsert: unknown }> = Partial<T["$inferInsert"]>;
const addMonitor = (name: string, over: Row<typeof schema.monitors> = {}, place = here) =>
  mockDatabase.insert(schema.monitors).values({ ...place, name, type: "http_request", target: "https://example.com", status: "up", enabled: true, frequencyMinutes: 1, ...over } as typeof schema.monitors.$inferInsert);
const addIncident = (title: string, over: Row<typeof schema.sreIncidents> = {}, place = here) =>
  mockDatabase.insert(schema.sreIncidents).values({ ...place, incidentNumber: ++number, title, severity: "sev2", status: "triggered", ...over } as typeof schema.sreIncidents.$inferInsert);
const addTest = (title: string, place = here) =>
  mockDatabase.insert(schema.tests).values({ ...place, title, script: "" } as typeof schema.tests.$inferInsert);
const addJob = (name: string, over: Row<typeof schema.jobs> = {}, place = here) =>
  mockDatabase.insert(schema.jobs).values({ ...place, name, status: "failed", ...over } as typeof schema.jobs.$inferInsert).returning();
const addService = (name: string, over: Row<typeof schema.sreServices> = {}, place = here) =>
  mockDatabase.insert(schema.sreServices).values({ ...place, name, ...over });
const addStatusPage = (name: string, place = here) =>
  mockDatabase.insert(schema.statusPages).values({ ...place, name, subdomain: randomUUID(), status: "published" } as typeof schema.statusPages.$inferInsert);
const addRequirement = (title: string, place = here) =>
  mockDatabase.insert(schema.requirements).values({ ...place, title, createdBy: "user" } as typeof schema.requirements.$inferInsert);
const addSchedule = (name: string, place = here) =>
  mockDatabase.insert(schema.onCallSchedules).values({ organizationId: place.organizationId, name, timezone: "UTC", rotation: "weekly", handoffTime: "09:00", anchorDate: "2026-01-05" });
const addOneOfEach = async (name: string, place = here) => {
  await addIncident(name, {}, place);
  await addMonitor(name, { status: "down" }, place);
  await addTest(name, place);
  await addJob(name, {}, place);
  await addService(name, {}, place);
  await addStatusPage(name, place);
  await addRequirement(name, place);
};

const search = (text: string, userRole = "project_editor", place = here) =>
  searchProject(text, {
    userId: creator, organizationId: place.organizationId, orgPendingDeletion: false, isCliAuth: false,
    project: { id: place.projectId, name: "Project", organizationId: place.organizationId, isDefault: true, userRole },
  } as AuthContext);
const names = async (type: SearchType, text: string, userRole?: string) =>
  (await search(text, userRole)).find((group) => group.type === type)?.items.map((item) => item.name) ?? [];

it("finds every type by name, open incidents first, each with its state", async () => {
  await addOneOfEach("Checkout");
  await addSchedule("Checkout");
  const groups = await search("heck");
  expect(groups.map(({ type, items, more }) => [type, items.map(({ name, state }) => [name, state]), more])).toEqual([
    ["incidents", [["Checkout", "sev2"]], false],
    ["monitors", [["Checkout", "down"]], false],
    ["tests", [["Checkout", undefined]], false],
    ["jobs", [["Checkout", "failed"]], false],
    ["services", [["Checkout", "active"]], false],
    ["statusPages", [["Checkout", "published"]], false],
    ["requirements", [["Checkout", "missing"]], false],
    ["onCall", [["Checkout", undefined]], false],
  ]);
});

it("finds nothing of another project, and only schedules are shared inside the organization", async () => {
  await addOneOfEach("Checkout", sibling);
  await addOneOfEach("Checkout", elsewhere);
  await addSchedule("Checkout", elsewhere);
  expect(await search("checkout")).toEqual([]);
  await addSchedule("Checkout shared", sibling);
  expect((await search("checkout")).map(({ type }) => type)).toEqual(["onCall"]);
});

it("lets a viewer find every type", async () => {
  await addOneOfEach("Checkout");
  expect((await search("checkout", "project_viewer")).map(({ type }) => type)).toEqual(
    ["incidents", "monitors", "tests", "jobs", "services", "statusPages", "requirements"],
  );
});

it.each([
  ["sre_incident", ["incidents", "onCall"]], ["monitor", ["monitors"]], ["test", ["tests"]], ["job", ["jobs"]],
  ["sre_service", ["services"]], ["status_page", ["statusPages"]], ["requirement", ["requirements"]],
])("leaves out what needs %s:view from someone without it", async (denied, types) => {
  await addOneOfEach("Checkout");
  await addSchedule("Checkout");
  const check = jest.mocked(checkPermissionWithContext);
  const actual = check.getMockImplementation()!;
  const all = (await search("checkout")).map(({ type }) => type);
  check.mockImplementation((resource, action, context) => !(resource === denied && action === "view") && actual(resource, action, context));
  try {
    expect((await search("checkout")).map(({ type }) => type)).toEqual(all.filter((type) => !types.includes(type)));
  } finally {
    check.mockImplementation(actual);
  }
});

it("leaves out items being deleted, merged services and resolved incidents", async () => {
  await addMonitor("Checkout", { deletingAt: new Date() });
  await addJob("Checkout", { deletingAt: new Date() });
  await addService("Checkout", { status: "merged" });
  await addIncident("Checkout", { status: "resolved", resolvedAt: new Date() });
  expect(await search("checkout")).toEqual([]);
});

it.each([
  ["%%", "Load 50%% up", "Load 50 up"],
  ["a_b", "job a_b", "job axb"],
  ["c:\\d", "disk c:\\d", "disk c:d"],
  ["o'", "It's o'clock", "It's oclock"],
])("takes %s as plain text", async (text, match, other) => {
  await addJob(match);
  await addJob(other);
  expect(await names("jobs", text)).toEqual([match]);
});

it("shows at most five of a type, names that start with the text first, and says when there are more", async () => {
  for (const name of ["The checkout 1", "The checkout 2", "The checkout 3", "The checkout 4", "Checkout B"]) await addTest(name);
  expect((await search("checkout"))[0]).toMatchObject({ type: "tests", more: false });
  await addTest("checkout a");
  const [tests] = await search("checkout");
  expect(tests).toMatchObject({ more: true });
  expect(tests!.items).toHaveLength(5);
  expect(tests!.items.slice(0, 2).map(({ name }) => name).sort()).toEqual(["Checkout B", "checkout a"]);
});

it("shows the worst open incidents first", async () => {
  await addIncident("Checkout slow", { severity: "sev4" });
  await addIncident("Checkout down", { severity: "sev1" });
  expect(await names("incidents", "checkout")).toEqual(["Checkout down", "Checkout slow"]);
});

it("finds a monitor by its address, after the ones found by name, and says which address", async () => {
  await addMonitor("A shop", { target: "https://pay.example.com/cart" });
  await addMonitor("Pay page", { target: "https://pay.example.com" });
  const [monitors] = await search("pay");
  expect(monitors!.items.map(({ name, address }) => [name, address])).toEqual([
    ["Pay page", undefined],
    ["A shop", "https://pay.example.com/cart"],
  ]);
});

it("does not take the test id of a synthetic monitor for an address", async () => {
  const testId = randomUUID();
  await addMonitor("Login flow", { type: "synthetic_test", target: testId });
  expect(await search(testId.slice(0, 8))).toEqual([]);
});

it("finds and shows only the host of an MCP server, as the monitors list does", async () => {
  await addMonitor("Tools", { type: "mcp_server", target: "https://mcp.example.com/t/tenant-key/mcp" });
  expect(await search("tenant-key")).toEqual([]);
  expect((await search("mcp.example"))[0]!.items[0]!.address).toBe("mcp.example.com");
});

it("never finds or shows the hidden part of an address", async () => {
  await addMonitor("API", { target: "https://robot:hunter2@api.example.com/health?token=s3cr3t&page=1" });
  for (const hidden of ["hunter2", "robot", "s3cr3t", "token=s3"]) expect(await search(hidden, "project_viewer")).toEqual([]);
  const [monitors] = await search("api.example", "project_viewer");
  expect(monitors!.items[0]!.address).toContain("api.example.com/health");
  expect(JSON.stringify(monitors)).not.toMatch(/hunter2|robot|s3cr3t/);
});

it("hides the password from someone who can edit monitors too, as the monitors table does", async () => {
  await addMonitor("API", { target: "https://robot:hunter2@api.example.com/health?page=1" });
  expect(await search("hunter2")).toEqual([]);
  expect((await search("robot"))[0]!.items[0]!.address).toBe("https://robot:•••@api.example.com/health?page=1");
});

it("does not let the mask itself confirm a guess", async () => {
  await addMonitor("API", { target: "https://robot:hunted@api.example.com/health?token=red4ct" });
  for (const guess of ["token=r", "token=red", "ed@api", "red"]) expect(await search(guess, "project_viewer")).toEqual([]);
});

it.each([["jobs", 100], ["statusPages", 100], ["monitors", 200], ["tests", 200], ["incidents", 500], ["requirements", 500]] as const)("says when the %s page does not load the whole project (over %i)", async (type, limit) => {
  const add = (name: string, count: number) => {
    const rows = <T,>(row: (name: string) => T) => Array.from({ length: count }, (_, index) => row(`${name} ${index}`));
    return {
      jobs: () => mockDatabase.insert(schema.jobs).values(rows((name) => ({ ...here, name }))),
      statusPages: () => mockDatabase.insert(schema.statusPages).values(rows((name) => ({ ...here, name, subdomain: randomUUID() })) as Array<typeof schema.statusPages.$inferInsert>),
      monitors: () => mockDatabase.insert(schema.monitors).values(rows((name) => ({ ...here, name, type: "http_request" as const, target: "https://example.com", frequencyMinutes: 1 }))),
      tests: () => mockDatabase.insert(schema.tests).values(rows((title) => ({ ...here, title, script: "" })) as Array<typeof schema.tests.$inferInsert>),
      incidents: () => mockDatabase.insert(schema.sreIncidents).values(rows((title) => ({ ...here, title, incidentNumber: ++number }))),
      requirements: () => mockDatabase.insert(schema.requirements).values(rows((title) => ({ ...here, title, createdBy: "user" })) as Array<typeof schema.requirements.$inferInsert>),
    }[type]();
  };
  await add("Checkout", 6);
  await add("Other", limit - 6);
  expect((await search("checkout"))[0]).toMatchObject({ type, more: true });
  expect((await search("checkout"))[0]).not.toHaveProperty("overList");
  await add("One more", 1);
  expect((await search("checkout"))[0]).toMatchObject({ type, more: true, overList: true });
});

it("does not hint at hidden matches through the five-item limit", async () => {
  for (let index = 0; index < 8; index++) await addMonitor(`A${index}`, { target: `https://a.example.com/?token=shop${index}` });
  await addMonitor("Z", { target: "https://shop.example.com" });
  const [monitors] = await search("shop", "project_viewer");
  expect(monitors).toMatchObject({ more: false, items: [{ name: "Z" }] });
});

it("reads a late heartbeat and a blocked job as their lists do", async () => {
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  await addMonitor("Backup", { type: "heartbeat", target: "", frequencyMinutes: 60, config: { heartbeat: { graceMinutes: 30 } }, heartbeatState: { lastPingAt: ago(70).toISOString(), lastPingKind: "ping" }, createdAt: ago(500) } as Row<typeof schema.monitors>);
  const [job] = await addJob("Backup", { status: "pending" });
  await mockDatabase.insert(schema.runs).values({ jobId: job!.id, projectId: here.projectId, status: "blocked" } as typeof schema.runs.$inferInsert);
  expect((await search("backup")).map(({ type, items }) => [type, items[0]!.state])).toEqual([["monitors", "late"], ["jobs", "blocked"]]);
});
