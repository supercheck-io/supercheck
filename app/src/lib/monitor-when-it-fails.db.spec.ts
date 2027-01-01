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
jest.mock("@/lib/notification-providers/crypto", () => ({
  decryptNotificationProviderConfig: (config: { broken?: boolean }) => {
    if (config.broken) throw new Error("cannot be read");
    return config;
  },
}));

import { loadMonitorWhenItFails } from "./monitor-when-it-fails";

const APP_ROOT = path.resolve(__dirname, "../..");
const databaseName = `when_it_fails_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

const org = randomUUID();
const otherOrg = randomUUID();
const project = randomUUID();
const otherProject = randomUUID();
const foreignProject = randomUUID();
const monitor = randomUUID();
const unused = randomUUID();
const all = { channels: true, services: true, statusPages: true };
const load = (scope = { organizationId: org, projectId: project }, id = monitor, may = all) => loadMonitorWhenItFails(scope, id, may);
const names = (items: Array<{ name: string }> | null) => items?.map(({ name }) => name);

const homes = [[org, project], [org, otherProject], [otherOrg, foreignProject]] as const;

async function service(name: string, { home = homes[0] as readonly [string, string], status = "active", relationship = "owned", linked = true } = {}) {
  const id = randomUUID();
  await client`INSERT INTO sre_services (id, organization_id, project_id, name, status) VALUES (${id}, ${home[0]}, ${home[1]}, ${name}, ${status})`;
  if (linked) await client`INSERT INTO sre_service_resources (id, service_id, resource_type, resource_id, relationship) VALUES (${randomUUID()}, ${id}, 'monitor', ${monitor}, ${relationship})`;
  return id;
}
async function page(name: string, components: Array<{ service?: string; direct?: boolean; shown?: boolean }>, { home = homes[0] as readonly [string, string], status = "published" } = {}) {
  const id = randomUUID();
  await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain, status) VALUES (${id}, ${home[0]}, ${home[1]}, ${name}, ${id.slice(0, 12)}, ${status})`;
  for (const { service: serviceId = null, direct, shown = true } of components) {
    const component = randomUUID();
    await client`INSERT INTO status_page_components (id, status_page_id, name, service_id, showcase) VALUES (${component}, ${id}, 'c', ${serviceId}, ${shown})`;
    if (direct) await client`INSERT INTO status_page_component_monitors (component_id, monitor_id) VALUES (${component}, ${monitor})`;
  }
}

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
  client = postgres(url.toString(), { max: 4, onnotice: () => {} });
  mockDatabase = drizzle(client);
  for (const id of [org, otherOrg]) await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${id}, 'o', ${id}, now())`;
  for (const [owner, id] of homes) await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${id}, ${owner}, 'p', ${id})`;
  for (const id of [monitor, unused]) await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target) VALUES (${id}, ${org}, ${project}, 'm', 'http_request', 'https://example.com')`;
}, 120_000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

beforeEach(async () => {
  for (const table of ["status_pages", "sre_service_resources", "sre_services", "monitor_notification_settings", "notification_providers"]) await client.unsafe(`DELETE FROM ${table}`);
});

it("has nothing for a monitor that is used nowhere, and reads only what the person may see", async () => {
  await service("Checkout");
  await page("Shop", [{ direct: true }]);
  expect(await load(undefined, unused)).toEqual({ channels: [], services: [], statusPages: [] });
  expect(await load(undefined, monitor, { channels: false, services: false, statusPages: false })).toEqual({ channels: null, services: null, statusPages: null });
});

it("gives the linked channels, and says which are off or cannot be read", async () => {
  const channel = async (name: string, config: object, enabled = true, home: readonly [string, string] = homes[0], linked = true) => {
    const id = randomUUID();
    await client`INSERT INTO notification_providers (id, organization_id, project_id, name, type, config, is_enabled) VALUES (${id}, ${home[0]}, ${home[1]}, ${name}, 'slack', ${JSON.stringify(config)}::text::jsonb, ${enabled})`;
    if (linked) await client`INSERT INTO monitor_notification_settings (monitor_id, notification_provider_id) VALUES (${monitor}, ${id})`;
  };
  await channel("Email", {});
  await channel("Old", {}, false);
  await channel("Broken", { broken: true });
  await channel("Not linked", {}, true, homes[0], false);
  await channel("Elsewhere", {}, true, homes[1]);
  const { channels } = await load();
  expect(channels).toEqual([
    { id: expect.any(String), name: "Broken", isEnabled: true, configUnavailable: true },
    { id: expect.any(String), name: "Email", isEnabled: true, configUnavailable: false },
    { id: expect.any(String), name: "Old", isEnabled: false, configUnavailable: false },
  ]);
});

it("puts the service that gets the incidents first, and leaves out merged ones and other projects", async () => {
  await service("Uses it", { relationship: "depends_on" });
  await service("Owns it");
  await service("Monitors it", { relationship: "monitors" });
  await service("Merged", { status: "merged" });
  await service("Other project", { home: homes[1] });
  await service("Other organization", { home: homes[2] });
  expect(names((await load()).services)).toEqual(["Monitors it", "Owns it", "Uses it"]);
});

it("finds published pages that show the monitor itself or through its service, each once", async () => {
  const mine = await service("Checkout");
  const merged = await service("Merged", { status: "merged" });
  const unrelated = await service("Unrelated", { linked: false });
  const elsewhere = await service("Elsewhere", { home: homes[1] });
  await page("Both", [{ direct: true }, { service: mine }]);
  await page("Direct", [{ direct: true }]);
  await page("Through the service", [{ service: mine }]);
  await page("Hidden", [{ direct: true, shown: false }, { service: mine, shown: false }]);
  await page("Draft", [{ direct: true }], { status: "draft" });
  await page("Archived", [{ direct: true }], { status: "archived" });
  await page("Another service", [{ service: unrelated }, { service: merged }, { service: elsewhere }, {}]);
  await page("Other project", [{ direct: true }, { service: mine }], { home: homes[1] });
  await page("Other organization", [{ direct: true }], { home: homes[2] });
  expect(names((await load()).statusPages)).toEqual(["Both", "Direct", "Through the service"]);
});
