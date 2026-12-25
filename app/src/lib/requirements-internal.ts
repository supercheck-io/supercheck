import { liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { eq, and, asc, desc, inArray, sql } from "drizzle-orm";
import {
  requirementCoverageSnapshots,
  testRequirements,
  tags,
  requirementTags,
  jobs,
  k6PerformanceRuns,
  jobTests,
  runs,
} from "@/db/schema";
import { computeCoverageStatus } from "@/lib/requirements/coverage-status";
import { RUN_CANCELLATION_MARKER } from "@/lib/run-cancellation-marker";
import { db } from "@/utils/db";
import { tagNameError } from "@/lib/tag-validation";
import { acquireXactLock, projectTagsLockKey } from "@/lib/middleware/plan-limit-lock";

// Either the shared pool or a transaction handle, so a caller can make the tag writes part of its own transaction.
export type Executor = Pick<
  typeof db,
  "select" | "selectDistinctOn" | "selectDistinct" | "insert" | "delete" | "update" | "execute"
>;

/** Raised when a requirement would exceed the tag cap; services map it to a validation failure (not a 500). */
export class TagLimitError extends Error {
  constructor() {
    super("Maximum of 10 tags allowed per requirement");
    this.name = "TagLimitError";
  }
}

/** Raised when a tag the requirement would create breaks the tag rules or the project's tag limit; mapped to a validation failure. */
export class TagRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TagRuleError";
  }
}

/** Same per-project cap as POST /api/tags. */
export const MAX_TAGS_PER_PROJECT = 50;

/** The marker document extraction puts on every requirement; shorter than the rules allow, so it is exempt. */
export const AI_EXTRACTION_TAG = "ai";

/** Bend a name to the tag rules: whitespace to "-", other invalid characters dropped, cut to 20. */
export function normalizeTagName(name: string): string {
  return name.trim().replace(/\s+/g, "-").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 20);
}

// Internal helpers: deliberately NOT in a "use server" module. Next.js exposes
// every export of a "use server" file as a client-callable endpoint, and these
// take raw IDs with no auth or tenant scoping. Callers must already be guarded.

/**
 * Sync tags for a requirement by replacing all existing tag associations.
 * Creates new tags in the centralized tags table if they don't exist.
 */
export async function syncRequirementTags(
  requirementId: string,
  tagIds: string[],
  executor: Executor = db
): Promise<void> {
  // Enforce maximum 10 tags per requirement (consistent with API route)
  if (tagIds.length > 10) {
    throw new TagLimitError();
  }

  // Delete existing tags for this requirement
  await executor
    .delete(requirementTags)
    .where(eq(requirementTags.requirementId, requirementId));

  // Insert new tags if any
  if (tagIds.length > 0) {
    await executor
      .insert(requirementTags)
      .values(
        tagIds.map((tagId) => ({
          requirementId,
          tagId,
          assignedAt: new Date(),
        }))
      )
      .onConflictDoNothing();
  }
}

/**
 * Sync tags from tag names (used by AI extraction).
 * Creates tags in centralized table if they don't exist,
 * then associates them with the requirement.
 */
export async function syncRequirementTagsByName(
  requirementId: string,
  tagNames: string[],
  organizationId: string,
  projectId: string,
  userId: string | null,
  executor: Executor = db,
  // Existing tags are linked by name whatever their spelling; only tags this call would CREATE must meet the tag
  // rules and the project limit. Strict (REST) throws TagRuleError. Lenient (the comma-separated server-action form,
  // used by document extraction) normalises a new name, and drops it when it is still invalid or the project is full.
  lenient = false
): Promise<void> {
  if (tagNames.length === 0) return;
  // The project-tag lock below is transaction-scoped, so it needs a transaction to live in.
  if (executor === db) {
    return db.transaction((tx) =>
      syncRequirementTagsByName(requirementId, tagNames, organizationId, projectId, userId, tx as unknown as Executor, lenient)
    );
  }

  // "AI" and "ai" are one tag (two rows differing only in case would collide), so dedupe case-insensitively and
  // keep the first spelling given for any tag that has to be created.
  const seen = new Set<string>();
  // The cap counts distinct tags: lenient mode keys on the normalised name, since "smoke!" and "smoke!!" both
  // become "smoke" (distinct stored names that merely normalise alike are still both looked up).
  const capKeys = new Set<string>();
  const requestedNames: string[] = [];
  let unusable = 0;
  for (const raw of tagNames) {
    const name = raw.trim();
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    // Lenient: a name that normalises to nothing, or to a name the rules still reject, is never created, so it
    // takes no cap slot. It is still looked up (a stored legacy tag of that exact name keeps its link), at most 10
    // of them to keep the lookup bounded.
    const normalized = lenient ? normalizeTagName(name) : name;
    if (lenient && (!normalized || (normalized !== AI_EXTRACTION_TAG && tagNameError(normalized)))) {
      if (unusable < 10) requestedNames.push(name);
      unusable++;
      continue;
    }
    requestedNames.push(name);
    capKeys.add(normalized.toLowerCase());
    // syncRequirementTags rejects more than 10, so 11 distinct tags already fail it; stop before an oversized lookup.
    if (capKeys.size > 10) break;
  }

  // Serialise with every other writer of this project's tags (POST /api/tags too), so the lookup, the project cap
  // count and the insert below see each other's rows. Nothing to look up means nothing can be created.
  if (requestedNames.length > 0) {
    await acquireXactLock(executor, projectTagsLockKey(organizationId, projectId));
  }

  // Lenient lookups also try the normalised spelling, so "Login Flow" reuses a stored "login-flow" instead of colliding.
  const lookupKeys = new Set<string>();
  for (const name of requestedNames) {
    lookupKeys.add(name.toLowerCase());
    if (lenient) lookupKeys.add(normalizeTagName(name).toLowerCase());
  }
  lookupKeys.delete("");

  // Match existing tags case-insensitively so "Smoke" reuses the stored "smoke" (or "Smoke") instead of adding a twin.
  const existingTags =
    lookupKeys.size === 0
      ? []
      : await executor
          .select({ id: tags.id, name: tags.name })
          .from(tags)
          .where(
            and(
              eq(tags.organizationId, organizationId),
              eq(tags.projectId, projectId),
              inArray(sql`lower(${tags.name})`, [...lookupKeys])
            )
          )
          .orderBy(asc(tags.createdAt), asc(tags.id));

  // Link ONE tag per requested name (legacy projects may hold case-twins): the exact-case match if any,
  // otherwise the oldest (rows arrive ordered by createdAt, id).
  const findExisting = (name: string) => {
    const candidates = existingTags.filter((t) => t.name.toLowerCase() === name.toLowerCase());
    return candidates.find((t) => t.name === name) ?? candidates[0];
  };

  const linkedIds = new Set<string>();
  const createKeys = new Set<string>();
  let tagsToCreate: string[] = [];
  for (const requested of requestedNames) {
    let name = requested;
    let pick = findExisting(name);
    if (!pick && lenient) {
      name = normalizeTagName(requested);
      pick = findExisting(name);
    }
    if (pick) {
      linkedIds.add(pick.id);
      continue;
    }
    const ruleError = lenient && name === AI_EXTRACTION_TAG ? null : tagNameError(name);
    if (ruleError) {
      if (lenient) continue;
      throw new TagRuleError(`Invalid tag "${name}": ${ruleError}`);
    }
    if (createKeys.has(name.toLowerCase())) continue;
    createKeys.add(name.toLowerCase());
    tagsToCreate.push(name);
  }

  if (tagsToCreate.length > 0) {
    const [{ count }] = await executor
      .select({ count: sql<number>`count(*)::int` })
      .from(tags)
      .where(and(eq(tags.organizationId, organizationId), eq(tags.projectId, projectId)));
    const room = Math.max(0, MAX_TAGS_PER_PROJECT - count);
    if (tagsToCreate.length > room) {
      if (!lenient) {
        throw new TagRuleError(`Maximum of ${MAX_TAGS_PER_PROJECT} tags allowed per project`);
      }
      tagsToCreate = tagsToCreate.slice(0, room);
    }
  }

  // Create missing tags
  const newTags: { id: string; name: string }[] = [];
  if (tagsToCreate.length > 0) {
    const defaultColors = [
      "#3B82F6", "#10B981", "#F59E0B", "#EF4444", "#8B5CF6",
      "#06B6D4", "#84CC16", "#F97316", "#EC4899", "#6B7280",
    ];

    const createdTags = await executor
      .insert(tags)
      .values(
        tagsToCreate.map((name, i) => ({
          name,
          organizationId,
          projectId,
          createdByUserId: userId,
          color: defaultColors[i % defaultColors.length],
        }))
      )
      .returning({ id: tags.id, name: tags.name });

    newTags.push(...createdTags);
  }

  // Sync requirement tags
  await syncRequirementTags(requirementId, [...linkedIds, ...newTags.map((t) => t.id)], executor);
}

/**
 * Update coverage snapshot for a requirement based on linked test results
 * This is called after linking/unlinking tests and by the coverage worker after job completion
 */
export async function updateCoverageSnapshot(
  requirementId: string,
  executor: Executor = db
): Promise<void> {
  // The recompute reads, then writes. Run on the shared pool, two concurrent recomputes (for example
  // two run deletions) could each write from stale inputs, so take the snapshot row lock first: the
  // second waits, then reads inputs that include the first one's committed changes.
  if (executor === db) {
    return db.transaction((tx) => recomputeCoverageSnapshot(requirementId, tx as unknown as Executor));
  }
  return recomputeCoverageSnapshot(requirementId, executor);
}

async function recomputeCoverageSnapshot(requirementId: string, executor: Executor): Promise<void> {
  await executor
    .select({ requirementId: requirementCoverageSnapshots.requirementId })
    .from(requirementCoverageSnapshots)
    .where(eq(requirementCoverageSnapshots.requirementId, requirementId))
    .for("update");

  // One statement, so the link set and the run statuses cannot drift apart between reads. Same rule as
  // the worker's getLinkedTestsWithStatus: a test's status is the latest terminal job run that ran it (runs.id breaks ties).
  const linkedTests = await executor
    .selectDistinctOn([testRequirements.testId], {
      testId: testRequirements.testId,
      // A job run records per-test outcomes in metadata.testStatuses; k6 records membership separately.
      status: sql<string | null>`coalesce(${runs.metadata}->'testStatuses'->>${testRequirements.testId}::text, ${runs.status})`,
    })
    .from(testRequirements)
    .leftJoin(jobTests, eq(jobTests.testId, testRequirements.testId))
    .leftJoin(
      runs,
      // A cancelled run is stored as "error" but has no test outcomes, so it must not decide coverage.
      and(
        eq(runs.jobId, jobTests.jobId),
        liveRunOfLiveJob(runs.jobId),
        inArray(runs.status, ["passed", "failed", "error"]),
        sql`${runs.errorDetails} is distinct from ${RUN_CANCELLATION_MARKER}`,
        // A k6 job can replace its only test. Its performance record identifies the test at execution time.
        sql`(not exists (select 1 from ${jobs} j where j.id = ${runs.jobId} and j.job_type = 'k6')
          or exists (select 1 from ${k6PerformanceRuns} k where k.run_id = ${runs.id} and k.test_id = ${testRequirements.testId}))`,
        // A run that recorded outcomes, but none for this test, did not run it (for example, it joined the job later).
        sql`(coalesce(${runs.metadata}->'testStatuses', '{}'::jsonb) = '{}'::jsonb or ${runs.metadata}->'testStatuses'->>${testRequirements.testId}::text is not null)`
      )
    )
    .where(eq(testRequirements.requirementId, requirementId))
    .orderBy(testRequirements.testId, sql`${runs.completedAt} desc nulls last`, desc(runs.id));

  const linkedTestCount = linkedTests.length;

  if (linkedTestCount === 0) {
    // No linked tests = missing coverage
    await executor
      .update(requirementCoverageSnapshots)
      .set({
        status: "missing",
        linkedTestCount: 0,
        passedTestCount: 0,
        failedTestCount: 0,
        lastEvaluatedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(requirementCoverageSnapshots.requirementId, requirementId));
    return;
  }

  const passedTestCount = linkedTests.filter((r) => r.status === "passed").length;
  const failedTestCount = linkedTests.filter((r) => r.status === "failed" || r.status === "error").length;

  await executor
    .update(requirementCoverageSnapshots)
    .set({
      status: computeCoverageStatus(linkedTestCount, passedTestCount, failedTestCount),
      linkedTestCount,
      passedTestCount,
      failedTestCount,
      lastEvaluatedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(requirementCoverageSnapshots.requirementId, requirementId));
}

/** Requirements linked to any of these tests, in a fixed order so that callers lock their snapshots in the same order. */
export async function requirementIdsOfTests(testIds: string[], executor: Executor = db): Promise<string[]> {
  if (testIds.length === 0) return [];
  const rows = await executor
    .selectDistinct({ requirementId: testRequirements.requirementId })
    .from(testRequirements)
    .where(inArray(testRequirements.testId, testIds))
    .orderBy(testRequirements.requirementId);
  return rows.map((row) => row.requirementId);
}

/** Recompute every requirement linked to a test in the job (after a run is cancelled or deleted). */
export async function updateCoverageSnapshotsForJob(jobId: string, executor: Executor = db): Promise<void> {
  const rows = await executor
    .selectDistinct({ requirementId: testRequirements.requirementId })
    .from(testRequirements)
    .innerJoin(jobTests, eq(jobTests.testId, testRequirements.testId))
    .where(eq(jobTests.jobId, jobId))
    // A fixed order keeps the snapshot locks taken inside one transaction deadlock-free.
    .orderBy(testRequirements.requirementId);
  for (const { requirementId } of rows) await updateCoverageSnapshot(requirementId, executor);
}
