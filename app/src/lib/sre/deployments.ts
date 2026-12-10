import { and, desc, eq, gte, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/utils/db";
import { SRE_DEPLOYMENT_STATUSES, sreServiceDeployments, sreServices, type SreDeploymentStatus } from "@/db/schema";

/** Clock skew allowed for a deploy time in the future, and the oldest deploy that may be recorded. */
const FUTURE_SKEW_MS = 5 * 60 * 1000;
const MAX_BACKFILL_MS = 30 * 24 * 60 * 60 * 1000;
export const DEPLOYMENT_LIST_LIMIT = 200;

const httpUrl = z
  .string()
  .trim()
  .max(500)
  .url()
  .refine((value) => /^https?:\/\//i.test(value), "Use an http or https URL")
  .refine((value) => {
    // Zod runs this even after .url() failed; that issue already reports a malformed value.
    if (!URL.canParse(value)) return true;
    const url = new URL(value);
    return !url.username && !url.password;
  }, "Remove credentials from the URL");

// CI text reaches terminals, the UI, MCP and AI prompts: no control or bidi characters (a message may keep tabs and newlines).
const CONTROL = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/;
const CONTROL_EXCEPT_WHITESPACE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/;
const plainLine = (max: number) => z.string().trim().min(1).max(max).refine((v) => !CONTROL.test(v), "Remove control characters");

const isoTime = z.string().datetime({ offset: true }).transform((value) => new Date(value));
const serviceName = plainLine(100);
const environmentName = z.string().trim().min(1).max(50).regex(/^[A-Za-z0-9._-]+$/, "Use letters, numbers, dots, dashes or underscores");

export const recordDeploymentSchema = z
  .object({
    service: serviceName,
    environment: environmentName.optional(),
    version: plainLine(128).optional(),
    commitSha: z.string().trim().regex(/^[0-9a-fA-F]{7,40}$/, "Use a 7 to 40 character commit SHA").transform((v) => v.toLowerCase()).optional(),
    commitMessage: z.string().max(2000).refine((v) => !CONTROL_EXCEPT_WHITESPACE.test(v), "Remove control characters").optional(),
    author: plainLine(200).optional(),
    url: httpUrl.optional(),
    status: z.enum(SRE_DEPLOYMENT_STATUSES).default("succeeded"),
    source: z.enum(["github", "kubernetes", "ci", "api"]).default("api"),
    sourceRef: plainLine(255).optional(),
    deployedAt: isoTime.optional(),
    finishedAt: isoTime.optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    const now = Date.now();
    // Zod still runs this after a field check failed, when a bad time is the raw string: compare real dates only.
    const time = (key: "deployedAt" | "finishedAt") => (input[key] instanceof Date ? (input[key] as Date).getTime() : undefined);
    for (const key of ["deployedAt", "finishedAt"] as const) {
      const value = time(key);
      if (value === undefined) continue;
      if (value > now + FUTURE_SKEW_MS) ctx.addIssue({ code: "custom", path: [key], message: "Can't be in the future" });
      if (value < now - MAX_BACKFILL_MS) ctx.addIssue({ code: "custom", path: [key], message: "Can't be more than 30 days ago" });
    }
    const deployed = time("deployedAt");
    const finished = time("finishedAt");
    if (deployed !== undefined && finished !== undefined && finished < deployed) {
      ctx.addIssue({ code: "custom", path: ["finishedAt"], message: "Must be after deployedAt" });
    }
    if (input.status === "in_progress" && input.finishedAt) {
      ctx.addIssue({ code: "custom", path: ["finishedAt"], message: "An in-progress deploy has no finish time" });
    }
  });

export type RecordDeploymentInput = z.input<typeof recordDeploymentSchema>;

export const listDeploymentsSchema = z
  .object({
    service: serviceName.optional(),
    environment: environmentName.optional(),
    since: isoTime.optional(),
    before: isoTime.optional(),
    /** With `before`: the last row's id, so deploys at the same time are not skipped between pages. */
    beforeId: z.string().guid().optional(),
    limit: z.coerce.number().int().min(1).max(DEPLOYMENT_LIST_LIMIT).default(50),
  })
  .strict()
  .refine((input) => !input.beforeId || input.before, { path: ["beforeId"], message: "Use with before" });

type Scope = { organizationId: string; projectId: string };

async function findService(scope: Scope, name: string) {
  const [service] = await db
    .select({ id: sreServices.id, name: sreServices.name })
    .from(sreServices)
    .where(
      and(
        eq(sreServices.organizationId, scope.organizationId),
        eq(sreServices.projectId, scope.projectId),
        eq(sreServices.status, "active"),
        sql`lower(${sreServices.name}) = lower(${name})`,
      ),
    )
    .orderBy(sql`${sreServices.name} = ${name} DESC`, sreServices.id)
    .limit(1);
  return service ?? null;
}

const deploymentColumns = {
  id: sreServiceDeployments.id,
  serviceId: sreServiceDeployments.serviceId,
  serviceName: sreServices.name,
  environment: sreServiceDeployments.environment,
  version: sreServiceDeployments.version,
  status: sreServiceDeployments.status,
  commitSha: sreServiceDeployments.commitSha,
  commitMessage: sreServiceDeployments.commitMessage,
  author: sreServiceDeployments.deployedBy,
  url: sreServiceDeployments.prUrl,
  source: sreServiceDeployments.source,
  sourceRef: sreServiceDeployments.sourceRef,
  deployedAt: sreServiceDeployments.deployedAt,
  finishedAt: sreServiceDeployments.finishedAt,
};

// A retried "started" call must never undo a finished deploy: rank only moves forward.
const statusRank = (column: unknown) =>
  sql`CASE ${column} WHEN 'in_progress' THEN 0 ELSE 1 END`;

export type RecordDeploymentResult =
  | { ok: true; created: boolean; deployment: { id: string; serviceId: string; status: SreDeploymentStatus } }
  | { ok: false; code: "not_found"; error: string };

/**
 * Records a deploy of a service in the caller's project. With a `sourceRef`, a repeat call updates the same deploy
 * (CI posts "started" then "finished"); status only moves from in progress to a final state. A `sourceRef` names one
 * deploy per environment: the same ref in another environment is a separate deploy, and reusing it for a later
 * release in the same environment updates the old row.
 */
export async function recordDeployment(scope: Scope, raw: z.output<typeof recordDeploymentSchema>): Promise<RecordDeploymentResult> {
  const service = await findService(scope, raw.service);
  if (!service) return { ok: false, code: "not_found", error: `Service "${raw.service}" was not found in this project` };

  // A finish call that omits the environment (from a direct API caller) continues the one in-progress deploy
  // with this reference; with none or several to choose from, it is a production deploy.
  let environment = raw.environment;
  if (!environment && raw.sourceRef && raw.status !== "in_progress") {
    const open = await db
      .select({ environment: sreServiceDeployments.environment })
      .from(sreServiceDeployments)
      .where(and(eq(sreServiceDeployments.serviceId, service.id), eq(sreServiceDeployments.sourceRef, raw.sourceRef), eq(sreServiceDeployments.status, "in_progress")))
      .limit(2);
    if (open.length === 1) environment = open[0].environment;
  }
  environment ??= "production";

  const now = new Date();
  // Defaults: a deploy without times started now (or when it finished); a final one without a finish time ends now,
  // never before it started.
  const deployedAt = raw.deployedAt ?? (raw.finishedAt && raw.finishedAt < now ? raw.finishedAt : now);
  const finishedAt =
    raw.status === "in_progress" ? null : raw.finishedAt ?? new Date(Math.max(now.getTime(), deployedAt.getTime()));
  const values = {
    serviceId: service.id,
    projectId: scope.projectId,
    deployedAt,
    finishedAt,
    deployedBy: raw.author ?? null,
    commitSha: raw.commitSha ?? null,
    commitMessage: raw.commitMessage ?? null,
    prUrl: raw.url ?? null,
    source: raw.source,
    sourceRef: raw.sourceRef ?? null,
    environment,
    version: raw.version ?? null,
    status: raw.status,
  };

  if (!values.sourceRef) {
    const [row] = await db.insert(sreServiceDeployments).values(values).returning({ id: sreServiceDeployments.id });
    return { ok: true, created: true, deployment: { id: row.id, serviceId: service.id, status: values.status } };
  }

  const t = sreServiceDeployments;
  const startSql = raw.deployedAt ? sql`LEAST(${t.deployedAt}, excluded.deployed_at)` : sql`${t.deployedAt}`;
  const [row] = await db
    .insert(t)
    .values(values)
    .onConflictDoUpdate({
      target: [t.serviceId, t.sourceRef, t.environment],
      targetWhere: sql`source_ref IS NOT NULL`,
      set: {
        status: sql`excluded.status`,
        // Keep the earliest reported start (a default start of "now" never moves it); the finish only moves later
        // and never before the start.
        deployedAt: startSql,
        finishedAt: sql`CASE WHEN excluded.finished_at IS NULL THEN ${t.finishedAt} ELSE GREATEST(${startSql}, ${t.finishedAt}, excluded.finished_at) END`,
        version: sql`COALESCE(excluded.version, ${t.version})`,
        commitSha: sql`COALESCE(excluded.commit_sha, ${t.commitSha})`,
        commitMessage: sql`COALESCE(excluded.commit_message, ${t.commitMessage})`,
        deployedBy: sql`COALESCE(excluded.deployed_by, ${t.deployedBy})`,
        prUrl: sql`COALESCE(excluded.pr_url, ${t.prUrl})`,
      },
      setWhere: sql`${statusRank(sql`excluded.status`)} >= ${statusRank(t.status)}`,
    })
    .returning({ id: t.id, status: t.status, inserted: sql<boolean>`(xmax = 0)` });

  if (row) return { ok: true, created: row.inserted, deployment: { id: row.id, serviceId: service.id, status: row.status } };
  // The update was skipped because the stored deploy is already final: report it unchanged.
  const [existing] = await db
    .select({ id: t.id, status: t.status })
    .from(t)
    .where(and(eq(t.serviceId, service.id), eq(t.sourceRef, values.sourceRef), eq(t.environment, values.environment)))
    .limit(1);
  // Retention can remove the row between the skipped update and this read; record it again rather than fail.
  if (!existing) return recordDeployment(scope, raw);
  return { ok: true, created: false, deployment: { id: existing.id, serviceId: service.id, status: existing.status } };
}

export type DeploymentListItem = Awaited<ReturnType<typeof listDeployments>>["deployments"][number];

/** Newest first, always inside the caller's project. An unknown service name gives an empty list. */
export async function listDeployments(scope: Scope, filters: z.output<typeof listDeploymentsSchema>) {
  const where = [eq(sreServiceDeployments.projectId, scope.projectId), eq(sreServices.organizationId, scope.organizationId)];
  if (filters.service) where.push(sql`lower(${sreServices.name}) = lower(${filters.service})`);
  if (filters.environment) where.push(eq(sreServiceDeployments.environment, filters.environment));
  if (filters.since) where.push(gte(sreServiceDeployments.deployedAt, filters.since));
  if (filters.before) {
    const before = lt(sreServiceDeployments.deployedAt, filters.before);
    where.push(filters.beforeId
      ? or(before, and(eq(sreServiceDeployments.deployedAt, filters.before), lt(sreServiceDeployments.id, filters.beforeId)))!
      : before);
  }
  const rows = await db
    .select(deploymentColumns)
    .from(sreServiceDeployments)
    .innerJoin(sreServices, eq(sreServiceDeployments.serviceId, sreServices.id))
    .where(and(...where))
    .orderBy(desc(sreServiceDeployments.deployedAt), desc(sreServiceDeployments.id))
    .limit(filters.limit + 1);
  return { deployments: rows.slice(0, filters.limit), truncated: rows.length > filters.limit };
}
