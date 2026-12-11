/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`). Proves the first stored tags and answer are never replaced.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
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
import { saveUserAttribution } from "./attribution-store";

const name = `attr_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../..");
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

async function newUser(createdAt = new Date()) {
  const [row] = await mockDatabase.insert(schema.user).values({ name: "U", email: `${randomUUID()}@example.com`, createdAt }).returning();
  return row.id;
}
const read = async (id: string) => (await mockDatabase.select().from(schema.userAttribution).where(eq(schema.userAttribution.userId, id)))[0];

describe("saveUserAttribution", () => {
  it("keeps the first tags as one unit, never mixing in a later link", async () => {
    const id = await newUser();
    await saveUserAttribution(id, { attribution: { source: "x", campaign: "launch" } });
    await saveUserAttribution(id, { attribution: { source: "linkedin", medium: "social" } });
    expect(await read(id)).toMatchObject({ source: "x", medium: null, campaign: "launch" });
  });
  it("takes tags only for a new account, and a referrer alone is never stored as tags", async () => {
    const old = await newUser(new Date(Date.now() - 8 * 86_400_000));
    await saveUserAttribution(old, { attribution: { source: "x" } });
    expect(await read(old)).toBeUndefined();
    const fresh = await newUser();
    await saveUserAttribution(fresh, { attribution: { referrerHost: "t.co" } });
    expect(await read(fresh)).toBeUndefined();
  });
  it("writes tags after an answer-only row, and keeps the tags after a later answer", async () => {
    const id = await newUser();
    await saveUserAttribution(id, { heardAbout: "github" });
    await saveUserAttribution(id, { attribution: { source: "bluesky", referrerHost: "bsky.app" } });
    await saveUserAttribution(id, { heardAbout: "reddit" });
    expect(await read(id)).toMatchObject({ source: "bluesky", referrerHost: "bsky.app", heardAbout: "github" });
  });
});
