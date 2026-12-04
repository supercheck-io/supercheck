/** @jest-environment node */
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { TELEMETRY_RETENTION_RULES, purgeTelemetryTable } from "./telemetry-retention";

const databaseName = `chat_retention_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const chats = TELEMETRY_RETENTION_RULES.find((rule) => rule.table === "sre_chat_conversations")!;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1 });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.pathname = `/${databaseName}`;
  client = postgres(url.toString(), { max: 1 });
  await client.unsafe(`CREATE TABLE sre_chat_conversations (id uuid PRIMARY KEY, updated_at timestamptz NOT NULL);
    CREATE TABLE sre_chat_messages (id uuid PRIMARY KEY, conversation_id uuid NOT NULL REFERENCES sre_chat_conversations(id) ON DELETE CASCADE)`);
});

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

it("removes chats idle past 90 days with their messages, and keeps chats still in use", async () => {
  const chat = async (daysIdle: number) => {
    const id = randomUUID();
    await client`INSERT INTO sre_chat_conversations VALUES (${id}, now() - make_interval(days => ${daysIdle}))`;
    await client`INSERT INTO sre_chat_messages VALUES (${randomUUID()}, ${id})`;
    return id;
  };
  const idle = await chat(91);
  const recent = await chat(89);

  const deleted = await purgeTelemetryTable((sql) => client.unsafe(sql), chats, { batchSize: 100, maxRecords: 1000 });

  expect(deleted).toBe(1);
  expect((await client`SELECT id FROM sre_chat_conversations`).map((row) => row.id)).toEqual([recent]);
  expect(await client`SELECT 1 FROM sre_chat_messages WHERE conversation_id = ${idle}`).toHaveLength(0);
  expect(await client`SELECT 1 FROM sre_chat_messages WHERE conversation_id = ${recent}`).toHaveLength(1);
});
