/** @jest-environment node */
// CI-only: needs TEST_DATABASE_URL (run with `npm run test:db`).
// The runner applies whatever is missing, by content, so a database that ran the on-call files before the plan files
// (the canaries did) must end up the same as one that never ran any of them.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";

const run = promisify(execFile);
const APP_ROOT = path.resolve(__dirname, "../..");
const MIGRATIONS = path.join(APP_ROOT, "src/db/migrations");
const files = readdirSync(MIGRATIONS).filter((file) => file.endsWith(".sql"));
const released = files.filter((file) => file < "0115");
const canary = [...released, "0117_on_call.sql", "0118_org_on_call.sql", "0119_mobile_devices.sql"];

let maintenance: ReturnType<typeof postgres>;
const names: string[] = [];

const migrate = (url: string) => run(process.execPath, [path.join(APP_ROOT, "scripts/db-migrate.js")], {
  cwd: APP_ROOT, timeout: 90_000, env: { ...process.env, DATABASE_URL: url, SELF_HOSTED: "true", NODE_ENV: "test" },
});

/** The state an older version left: its files on record, and its plans. Not by the script, whose seed has plans the old schema refuses. */
async function leftBy(db: ReturnType<typeof postgres>, before: string[]) {
  await db`CREATE TABLE "__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`;
  for (const file of before) {
    const content = readFileSync(path.join(MIGRATIONS, file), "utf8");
    const statements = content.split("--> statement-breakpoint").filter((statement) => statement.trim());
    const apply = async (sql: Pick<typeof db, "unsafe">) => { for (const statement of statements) await sql.unsafe(statement); };
    await (content.includes("supercheck:no-transaction") ? apply(db) : db.begin(apply));
    await db`INSERT INTO "__drizzle_migrations" (hash, created_at) VALUES (${createHash("md5").update(content).digest("hex")}, ${Date.now()})`;
  }
  await db`
    INSERT INTO plan_limits (id, plan, max_monitors, min_check_interval_minutes, playwright_minutes_included, k6_vu_minutes_included, ai_credits_included, sre_investigation_units_included,
      default_spending_limit_cents, running_capacity, queued_capacity, max_team_members, max_organizations, max_projects, max_status_pages, max_status_page_subscribers,
      custom_domains, data_retention_days, aggregated_data_retention_days, job_data_retention_days)
    VALUES (gen_random_uuid(), 'plus', 50, 1, 3000, 30000, 500, 100, 7000, 5, 50, 5, 1, 10, 5, 1000, true, 7, 30, 30),
      (gen_random_uuid(), 'pro', 200, 1, 10000, 100000, 3000, 500, 30000, 10, 100, 25, 1, 50, 20, 10000, true, 30, 90, 90)`;
  await db`
    INSERT INTO overage_pricing (id, plan, playwright_minute_price_cents, k6_vu_minute_price_cents, k6_vu_minute_price_cents_override, ai_credit_price_cents, sre_investigation_unit_price_cents)
    VALUES (gen_random_uuid(), 'pro', 0.5, 1, 0.1, 0, 25)`;
  await db`INSERT INTO organization (id, name, slug, created_at) VALUES (${randomUUID()}, 'Before', 'before', now())`;
}

/** A database that ran `before`, was in use, and then got this release. */
async function upgraded(before: string[] | null) {
  const name = `on_call_upgrade_${randomUUID().replaceAll("-", "")}`;
  names.push(name);
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `/${name}`;
  const db = postgres(url.toString(), { max: 1, onnotice: () => {} });
  try {
    if (before) await leftBy(db, before);
    await migrate(url.toString());
    const [{ applied }] = await db<{ applied: number }[]>`SELECT count(*)::int AS applied FROM "__drizzle_migrations"`;
    const columns = await db`
      SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' ORDER BY 1, 2`;
    const constraints = await db`
      SELECT conrelid::regclass::text AS on_table, conname, pg_get_constraintdef(oid) AS definition, convalidated FROM pg_constraint
      WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`;
    const indexes = await db`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1`;
    const plans = await db`
      SELECT plan, max_team_members, max_on_call_schedules, max_escalation_policies, max_on_call_calls FROM plan_limits ORDER BY plan`;
    const [{ kept }] = await db<{ kept: number }[]>`SELECT count(*)::int AS kept FROM organization WHERE slug = 'before'`;
    return { applied, kept, result: { columns: [...columns], constraints: [...constraints], indexes: [...indexes], plans: [...plans] } };
  } finally {
    await db.end({ timeout: 5 });
  }
}

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
});
afterAll(async () => {
  for (const name of names) await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

it("ends the same from an empty database, the last release and a canary that already had on-call", async () => {
  const empty = await upgraded(null);
  expect(empty.applied).toBe(files.length);
  expect(empty.result.plans).toEqual([
    { plan: "free", max_team_members: 1, max_on_call_schedules: 0, max_escalation_policies: 0, max_on_call_calls: 0 },
    { plan: "plus", max_team_members: 5, max_on_call_schedules: 1, max_escalation_policies: 1, max_on_call_calls: 0 },
    { plan: "pro", max_team_members: 10, max_on_call_schedules: null, max_escalation_policies: null, max_on_call_calls: 100 },
    { plan: "unlimited", max_team_members: 999, max_on_call_schedules: null, max_escalation_policies: null, max_on_call_calls: null },
  ]);
  for (const before of [released, canary]) {
    const later = await upgraded(before);
    expect(later).toMatchObject({ applied: files.length, kept: 1 });
    expect(later.result).toEqual(empty.result);
  }
}, 280_000);
