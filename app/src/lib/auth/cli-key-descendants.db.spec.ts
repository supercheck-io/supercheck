/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`).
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

import { descendantKeyIds, issueCliApiKeyAtomically } from "./cli-key-service";

const execFileAsync = promisify(execFile);
const dbName = `cli_key_tree_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${dbName}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${dbName}`;
  const appRoot = path.resolve(__dirname, "../../..");
  await execFileAsync(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

it("finds every key minted, directly or through other minted keys, and nothing else", async () => {
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  const [owner] = await mockDatabase.insert(schema.user).values({ name: "O", email: `${randomUUID()}@example.com` }).returning();
  const mint = async (name: string, parentKeyId?: string) => {
    const issued = await issueCliApiKeyAtomically({ userId: owner.id, organizationId: org.id, projectId: project.id, name, parentKeyId });
    if (!issued.ok) throw new Error(issued.reason);
    return issued.key.id;
  };
  const root = await mint("root");
  const child = await mint("child", root);
  const grandchild = await mint("grandchild", child);
  const unrelated = await mint("unrelated");

  // A parent that was disabled (or deleted) mid-mint cannot gain a live child.
  await mockDatabase.update(schema.apikey).set({ enabled: false }).where(eq(schema.apikey.id, unrelated));
  await expect(mint("orphan", unrelated)).rejects.toThrow("parent_expired");
  await expect(mint("orphan2", randomUUID())).rejects.toThrow("parent_expired");

  expect((await descendantKeyIds(mockDatabase, root)).sort()).toEqual([child, grandchild].sort());
  expect(await descendantKeyIds(mockDatabase, child)).toEqual([grandchild]);
  expect(await descendantKeyIds(mockDatabase, unrelated)).toEqual([]);
});
