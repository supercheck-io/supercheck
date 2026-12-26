import { and, eq, inArray, sql } from "drizzle-orm";

import { onCallDeliveries as deliveries, onCallRuns, sreIncidents } from "@/db/schema";
import { db } from "@/utils/db";

import type { Delivery } from "./engine";
import { runStillNeeded, stepStillRuns } from "./still-needed";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Scope = Pick<Delivery, "organizationId" | "projectId" | "userId" | "method">;
export type Batch = { pages: Delivery[]; anchor?: string; root?: string; quiet?: boolean };
export const LEASE_SECONDS = 150;

export async function lockPerson(tx: Tx, page: Scope) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${[page.projectId, page.userId, page.method].join(":")}, 0))`);
}

const scope = (page: Scope) => sql`d.organization_id = ${page.organizationId}::uuid AND d.project_id = ${page.projectId}::uuid
  AND d.user_id = ${page.userId}::uuid AND d.method = ${page.method} AND d.kind = 'page'`;

// An upgrade sounds in its own right. Its step's timeline entry keeps the original notification identity.
const groups = (page: Scope) => sql`WITH sounds AS (
  SELECT d.id, d.sent_at, d.severity, coalesce((t.event_data->>(d.method || 'Group'))::uuid, d.id) AS root
  FROM on_call_deliveries d JOIN on_call_runs r ON r.id = d.run_id
  LEFT JOIN sre_incident_timeline_events t ON t.incident_id = r.incident_id AND t.created_at = d.created_at
    AND t.event_data->>'state' IN ('paged','passed')
  WHERE ${scope(page)} AND d.status = 'sent' AND d.joined_id IS NULL
), grouped AS (
  SELECT d.id, d.run_id, s.root, r.incident_id, d.ring_at, d.status,
    ${runStillNeeded(sql`d.run_id`)} AS needed
  FROM on_call_deliveries d JOIN sounds s ON s.id = coalesce(d.joined_id, d.id)
  JOIN on_call_runs r ON r.id = d.run_id
  WHERE ${scope(page)} AND d.status IN ('sent','pending')
)`;

export async function rememberUpgrade(tx: Tx, page: Delivery, root: string) {
  await tx.execute(sql`UPDATE sre_incident_timeline_events t
    SET event_data = t.event_data || jsonb_build_object(d.method || 'Group', ${root}::text)
    FROM on_call_deliveries d JOIN on_call_runs r ON r.id = d.run_id
    WHERE d.id = ${page.id}::uuid AND t.incident_id = r.incident_id AND t.created_at = d.created_at
      AND t.event_data->>'state' IN ('paged','passed')`);
}

export async function rootOf(tx: Tx, page: Delivery) {
  const [row] = await tx.execute<{ root: string }>(sql`${groups(page)} SELECT root FROM grouped WHERE id = ${page.id}::uuid`);
  return row?.root ?? page.id;
}

export async function otherIncidents(page: Scope, runId: string) {
  return db.execute<{ id: string; number: number; title: string }>(sql`${groups(page)}
    SELECT DISTINCT i.id, i.incident_number AS number, i.title FROM grouped g JOIN sre_incidents i ON i.id = g.incident_id
    WHERE g.needed AND g.run_id <> ${runId}::uuid AND g.root IN
      (SELECT root FROM grouped WHERE run_id = ${runId}::uuid AND needed)
    ORDER BY number LIMIT 49`);
}

export async function phoneGroup(page: Scope, root: string, claimed: string[]) {
  return db.execute<{ id: string; number: number; title: string; severity: string; projectName: string; tag: string }>(sql`${groups(page)}
    SELECT DISTINCT i.id, i.incident_number AS number, i.title, i.severity, p.name AS "projectName",
      (SELECT incident_id FROM grouped WHERE id = ${root}::uuid) AS tag
    FROM on_call_deliveries d JOIN on_call_runs r ON r.id = d.run_id JOIN sre_incidents i ON i.id = r.incident_id
    JOIN projects p ON p.id = d.project_id
    WHERE ${scope(page)} AND ${runStillNeeded(sql`d.run_id`)} AND (
      (d.id = ANY(${`{${claimed.join(",")}}`}::uuid[]) AND d.status = 'pending' AND ${stepStillRuns})
      OR d.id IN (SELECT id FROM grouped WHERE root = ${root}::uuid AND ring_at < 'infinity' AND status = 'sent'))
    ORDER BY i.severity, number`);
}

export async function setGroupRing(tx: Tx, page: Delivery, root: string, handled: boolean) {
  return tx.execute(sql`${groups(page)}
    UPDATE on_call_deliveries d SET ring_at = ${handled ? sql`NULL` : sql`now() + interval '50 seconds'`}
    FROM grouped g WHERE d.id = g.id AND g.root = ${root}::uuid AND
      ${handled ? sql`NOT g.needed AND g.ring_at IS NOT NULL` : sql`g.needed AND g.ring_at < 'infinity'`}
    RETURNING d.id`);
}

// Only successful sounds start a window. A sender's lease reveals when it started, even in another replica.
export async function ringOrJoin(tx: Tx, page: Delivery) {
  const [sound] = await tx.execute<{ id: string; root: string; severity: string; until: string }>(sql`${groups(page)}
    SELECT s.id, s.root, s.severity, s.sent_at + interval '2 minutes' AS until FROM sounds s
    WHERE s.sent_at > clock_timestamp() - interval '2 minutes' AND s.severity IS NOT NULL
      AND EXISTS (SELECT 1 FROM grouped g WHERE g.root = s.root AND g.status = 'sent' AND g.needed
        AND (${page.method} <> 'push' OR g.ring_at < 'infinity'))
    ORDER BY s.sent_at DESC LIMIT 1`);
  if (sound && page.severity && page.severity >= sound.severity) return { sound, quiet: true };
  const [busy] = await tx.execute<{ until: string }>(sql`
    SELECT d.retry_at - make_interval(secs => ${LEASE_SECONDS - 20}) AS until FROM on_call_deliveries d
    WHERE ${scope(page)} AND d.status = 'pending' AND d.attempts > 0 AND d.joined_id IS NULL
      AND d.retry_at > clock_timestamp() + make_interval(secs => ${LEASE_SECONDS - 20})
    ORDER BY d.retry_at LIMIT 1`);
  return { sound, quiet: false, wait: busy?.until };
}

export async function claimPages(tx: Tx, seed: Delivery): Promise<Batch | undefined> {
  await lockPerson(tx, seed);
  const rows = await tx.select({ page: deliveries, severity: sreIncidents.severity,
    passed: sql<boolean>`EXISTS (SELECT 1 FROM sre_incident_timeline_events t WHERE t.incident_id = ${sreIncidents.id}
      AND t.created_at = ${deliveries.createdAt} AND t.event_data->>'state' = 'passed')`,
  }).from(deliveries).innerJoin(onCallRuns, eq(onCallRuns.id, deliveries.runId)).innerJoin(sreIncidents, eq(sreIncidents.id, onCallRuns.incidentId))
    .where(and(eq(deliveries.projectId, seed.projectId), eq(deliveries.organizationId, seed.organizationId), eq(deliveries.userId, seed.userId!),
      eq(deliveries.method, seed.method), eq(deliveries.kind, "page"), eq(deliveries.status, "pending"),
      sql`${deliveries.retryAt} <= now()`, runStillNeeded(sql`${deliveries.runId}`),
      seed.method === "push" ? sql`${onCallRuns.status} = 'paging' AND ${deliveries.position} >= ${onCallRuns.position} - 1` : undefined))
    .orderBy(sreIncidents.severity, deliveries.createdAt, deliveries.id).for("update", { of: deliveries });
  const first = rows.find(({ page }) => page.id === seed.id);
  if (!first) return;
  const followUp = seed.method === "email" && first.page.joinedId;
  const pages = rows.filter(({ page, passed }) => first.passed ? page.id === seed.id :
    !passed && (followUp ? page.joinedId === followUp : !page.joinedId))
    .map(({ page, severity }) => ({ ...page, severity, attempts: page.attempts + 1 }));
  const ids = inArray(deliveries.id, pages.map((p) => p.id));
  const decision = first.passed || followUp ? undefined : await ringOrJoin(tx, pages[0]!);
  if (decision?.wait) {
    await tx.update(deliveries).set({ retryAt: sql`${decision.wait}::timestamptz` }).where(ids);
    return;
  }
  if (decision?.quiet && seed.method === "email") {
    await tx.update(deliveries).set({ retryAt: sql`${decision.sound!.until}::timestamptz`, joinedId: decision.sound!.id }).where(ids);
    return;
  }
  await tx.update(deliveries).set({ attempts: sql`${deliveries.attempts} + 1`, retryAt: sql`now() + make_interval(secs => ${LEASE_SECONDS})` }).where(ids);
  return { pages, anchor: followUp || decision?.sound?.id, root: decision?.sound?.root, quiet: decision?.quiet };
}
