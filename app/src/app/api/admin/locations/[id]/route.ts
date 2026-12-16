import { isUuid } from "@/lib/uuid";
import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/admin";
import { adminDeniedResponse } from "@/lib/admin-errors";
import { db } from "@/utils/db";
import { locations } from "@/db/schema/locations";
import { Queue } from "bullmq";
import { eq, ne } from "drizzle-orm";
import { invalidateLocationCache, LOCAL_LOCATION_CODE, shouldExcludeLocal } from "@/lib/location-registry";
import { updateLocationSchema } from "@/lib/validations/location";
import { getRedisConnection, invalidateQueueMaps, k6QueueName, monitorQueueName, queueLogger } from "@/lib/queue";
import { invalidateQueueEventHub } from "@/lib/queue-event-hub";
import { getCurrentUser } from "@/lib/session";
import { logAdminEvent } from "@/lib/audit-logger";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";

type RouteParams = { params: Promise<{ id: string }> };

/** Remove the Redis keys of a deleted location's queues, only while the code is unused and the queue holds no live work. */
async function removeDeletedLocationQueues(code: string): Promise<void> {
  const connection = await getRedisConnection();
  for (const name of [k6QueueName(code), monitorQueueName(code)]) {
    const queue = new Queue(name, { connection });
    queue.on("error", () => undefined);
    try {
      // The code may have been re-created, or a late job may have arrived, since the delete.
      const [recreated] = await db.select({ id: locations.id }).from(locations).where(eq(locations.code, code)).limit(1);
      if (recreated) return;
      const counts = await queue.getJobCounts("active", "waiting", "delayed", "paused", "prioritized", "waiting-children");
      if (Object.values(counts).some((count) => count > 0)) continue;
      try {
        // shortcut: a job added in the one round trip between the count and obliterate is lost with the queue. Pausing would
        // not help (BullMQ still accepts adds to a paused queue); closing it needs an obliterate-if-empty Lua script. The code
        // is gone from the database and the location cache, so no producer should still route here.
        await queue.obliterate(); // Throws on active jobs unless forced; never forced here
      } catch (error) {
        await queue.resume().catch(() => undefined); // obliterate pauses first; a re-created code must not inherit a paused queue
        throw error;
      }
    } finally {
      await queue.close();
    }
  }
}

/** Audit trail for a committed location change; never fails the request. */
async function auditLocationChange(action: string, locationId: string, metadata: Record<string, unknown>) {
  try {
    const actor = await getCurrentUser();
    if (actor) await logAdminEvent(actor.id, action, undefined, "location", locationId, metadata);
  } catch (err) {
    queueLogger.warn({ err }, "Location audit logging failed (non-fatal)");
  }
}

async function countCapacityQueuedJobsForLocation(locationCode: string): Promise<number> {
  const redis = await getRedisConnection();
  let totalMatches = 0;
  let cursor = "0";

  do {
    const [nextCursor, keys] = await redis.scan(
      cursor,
      "MATCH",
      "capacity:queued:*",
      "COUNT",
      100
    );
    cursor = nextCursor;

    for (const queuedKey of keys) {
      const jobIds = await redis.zrange(queuedKey, 0, -1).catch(() => []);
      if (jobIds.length === 0) continue;

      const jobPayloads = await redis
        .mget(jobIds.map((jobId) => `capacity:job:${jobId}`))
        .catch(() => []);

      for (const payload of jobPayloads) {
        if (!payload) continue;
        try {
          const parsed: unknown = JSON.parse(payload);
          if (
            typeof parsed === 'object' &&
            parsed !== null &&
            'taskData' in parsed &&
            typeof (parsed as Record<string, unknown>).taskData === 'object' &&
            (parsed as Record<string, unknown>).taskData !== null &&
            ((parsed as { taskData: Record<string, unknown> }).taskData).location === locationCode
          ) {
            totalMatches += 1;
          }
        } catch {
          // Ignore malformed payloads
        }
      }
    }
  } while (cursor !== "0");

  return totalMatches;
}

/**
 * PATCH /api/admin/locations/[id] — Update a location (Super Admin)
 */
export async function PATCH(request: NextRequest, { params }: RouteParams) {
  try {
    await requireAdmin();
    const originError = requireSessionSameOrigin(request);
    if (originError) return originError;
    const { id } = await params;

    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const body = read.body;
    const parsed = updateLocationSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { success: false, error: parsed.error.issues[0]?.message || "Invalid input" },
        { status: 400 }
      );
    }

    // Check location exists
    if (!isUuid((await params).id)) return NextResponse.json({ error: "Location not found" }, { status: 404 });
    const [existing] = await db
      .select()
      .from(locations)
      .where(eq(locations.id, id))
      .limit(1);

    if (!existing) {
      return NextResponse.json(
        { success: false, error: "Location not found" },
        { status: 404 }
      );
    }

    // Prevent disabling the "local" location — it is the system fallback for
    // self-hosted installations and cannot be re-created via the API.
    if (parsed.data.isEnabled === false && existing.code === "local") {
      return NextResponse.json(
        {
          success: false,
          error: 'The "local" location cannot be disabled. It is the system fallback for self-hosted deployments.',
        },
        { status: 403 }
      );
    }

    if (
      !(parsed.data.isEnabled ?? existing.isEnabled) &&
      (parsed.data.isDefault ?? existing.isDefault)
    ) {
      return NextResponse.json(
        { success: false, error: "A disabled location cannot be the default location" },
        { status: 400 }
      );
    }

    // Use a transaction to prevent TOCTOU races on default enforcement and disable guard
    const updated = await db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(locations)
        .where(eq(locations.id, id))
        .limit(1)
        .for("update");
      if (!current) {
        throw new Error("CONFLICT:Location changed. Refresh and try again.");
      }
      if (
        !(parsed.data.isEnabled ?? current.isEnabled) &&
        (parsed.data.isDefault ?? current.isDefault)
      ) {
        throw new Error("CONFLICT:A disabled location cannot be the default location. Refresh and try again.");
      }
      // Enforce single default: clear others before setting new default
      if (parsed.data.isDefault) {
        await tx
          .update(locations)
          .set({ isDefault: false, updatedAt: new Date() })
          .where(ne(locations.id, id));
      }

      // Block disabling the last enabled location.
      // In cloud mode, exclude the hidden "local" row from the count so it doesn't
      // inflate the number of usable locations ("local" is invisible to all consumers).
      if (parsed.data.isEnabled === false && current.isEnabled) {
        const enabledRows = await tx
          .select({ code: locations.code })
          .from(locations)
          .where(eq(locations.isEnabled, true));
        const visibleCount = shouldExcludeLocal()
          ? enabledRows.filter((r) => r.code !== LOCAL_LOCATION_CODE).length
          : enabledRows.length;
        if (visibleCount <= 1) {
          throw new Error("CONFLICT:Cannot disable the last enabled location. At least one enabled location must exist.");
        }
      }

      const [result] = await tx
        .update(locations)
        .set({ ...parsed.data, updatedAt: new Date() })
        .where(eq(locations.id, id))
        .returning();

      return result;
    });

    invalidateLocationCache();

    // Rebuild queue maps when location enabled/disabled state may have changed
    try {
      await invalidateQueueMaps();
    } catch (err) {
      queueLogger.warn({ err }, "Queue map invalidation after location update failed (non-fatal)");
    }

    // Refresh SSE event hub so it reflects the updated location state
    try {
      await invalidateQueueEventHub();
    } catch (err) {
      queueLogger.warn({ err }, "Queue event hub refresh after location update failed (non-fatal)");
    }

    try {
      const { invalidateBullBoard } = await import(
        "@/lib/bull-board/state"
      );
      invalidateBullBoard();
    } catch {
      // Best-effort
    }

    await auditLocationChange("location_updated", id, { code: existing.code, changed: Object.keys(parsed.data) });

    return NextResponse.json({ success: true, data: updated });
  } catch (error: unknown) {
    const denied = adminDeniedResponse(error);
    if (denied) return denied;
    if (error != null && typeof error === "object" && "code" in error && (error as { code: string }).code === "23505") {
      return NextResponse.json(
        { success: false, error: "Another location is already set as default. Please try again." },
        { status: 409 }
      );
    }
    const message = error instanceof Error ? error.message : "Internal server error";
    if (message.startsWith("CONFLICT:")) {
      return NextResponse.json(
        { success: false, error: message.slice("CONFLICT:".length) },
        { status: 409 }
      );
    }
    const status = message.includes("privileges required") ? 403 : 500;
    return NextResponse.json({ success: false, error: message }, { status });
  }
}

/**
 * DELETE /api/admin/locations/[id] — Delete a location (Super Admin)
 */
export async function DELETE(request: NextRequest, { params }: RouteParams) {
  try {
    await requireAdmin();
    const originError = requireSessionSameOrigin(request);
    if (originError) return originError;
    const { id } = await params;

    // Check location exists
    if (!isUuid((await params).id)) return NextResponse.json({ error: "Location not found" }, { status: 404 });
    const [existing] = await db
      .select()
      .from(locations)
      .where(eq(locations.id, id))
      .limit(1);

    if (!existing) {
      return NextResponse.json(
        { success: false, error: "Location not found" },
        { status: 404 }
      );
    }

    // The "local" location is the ultimate fallback for self-hosted setups
    // and the getFirstDefaultLocationCode() safety net. Deleting it creates
    // an unrecoverable state because createLocationSchema reserves "local"
    // and prevents re-creation through the API.
    if (existing.code === "local") {
      return NextResponse.json(
        {
          success: false,
          error: 'The "local" location cannot be deleted. It is reserved as the self-hosted fallback location.',
        },
        { status: 403 }
      );
    }

    // Check for active, waiting, delayed, or prioritized jobs in this location's queues
    const redis = await getRedisConnection();
    const queuePrefixes = [`k6-${existing.code}`, `monitor-${existing.code}`];
    for (const prefix of queuePrefixes) {
      // BullMQ v5+ key types: `:wait` (list), `:active` (list), `:delayed` (sorted set), `:prioritized` (sorted set)
      const waitKey = `bull:${prefix}:wait`;
      const activeKey = `bull:${prefix}:active`;
      const delayedKey = `bull:${prefix}:delayed`;
      const prioritizedKey = `bull:${prefix}:prioritized`;
      const [waitingCount, activeCount, delayedCount, prioritizedCount] = await Promise.all([
        redis.llen(waitKey).catch(() => 0),
        redis.llen(activeKey).catch(() => 0),
        redis.zcard(delayedKey).catch(() => 0),
        redis.zcard(prioritizedKey).catch(() => 0),
      ]);
      const totalJobs = waitingCount + activeCount + delayedCount + prioritizedCount;
      if (totalJobs > 0) {
        return NextResponse.json(
          {
            success: false,
            error: `Cannot delete location "${existing.code}": ${totalJobs} active/waiting/delayed/prioritized jobs in queue. Drain the queue first.`,
          },
          { status: 409 }
        );
      }
    }

    const queuedCapacityJobs = await countCapacityQueuedJobsForLocation(existing.code);
    if (queuedCapacityJobs > 0) {
      return NextResponse.json(
        {
          success: false,
          error: `Cannot delete location "${existing.code}": ${queuedCapacityJobs} queued capacity-managed K6 job(s) still target this location. Drain or cancel them first.`,
        },
        { status: 409 }
      );
    }

    // Use a transaction for atomic count check + delete to prevent TOCTOU race.
    // In cloud mode, exclude the hidden "local" row from the count so deleting
    // the last *visible* region is correctly blocked.
    await db.transaction(async (tx) => {
      if (existing.isEnabled) {
        const enabledRows = await tx
          .select({ code: locations.code })
          .from(locations)
          .where(eq(locations.isEnabled, true));
        const visibleCount = shouldExcludeLocal()
          ? enabledRows.filter((r) => r.code !== LOCAL_LOCATION_CODE).length
          : enabledRows.length;
        if (visibleCount <= 1) {
          throw new Error("CONFLICT:Cannot delete the last enabled location. At least one enabled location must exist.");
        }
      }

      // Delete (project_locations cascade handled by ON DELETE CASCADE)
      await tx.delete(locations).where(eq(locations.id, id));
    });

    invalidateLocationCache();

    // Rebuild queue maps so deleted location's queues are removed
    try {
      await invalidateQueueMaps();
    } catch (err) {
      queueLogger.warn({ err }, "Queue map invalidation after location delete failed (non-fatal)");
    }

    // Refresh SSE event hub so it stops listening to the deleted location's queues
    try {
      await invalidateQueueEventHub();
    } catch (err) {
      queueLogger.warn({ err }, "Queue event hub refresh after location delete failed (non-fatal)");
    }

    try {
      const { invalidateBullBoard } = await import(
        "@/lib/bull-board/state"
      );
      invalidateBullBoard();
    } catch {
      // Best-effort
    }

    // Queue clients are closed above, so the leftover Redis keys can go.
    try {
      await removeDeletedLocationQueues(existing.code);
    } catch (err) {
      queueLogger.warn({ err }, "Redis key cleanup after location delete failed (non-fatal)");
    }

    await auditLocationChange("location_deleted", id, { code: existing.code });

    return NextResponse.json({ success: true });
  } catch (error) {
    const denied = adminDeniedResponse(error);
    if (denied) return denied;
    const message = error instanceof Error ? error.message : "Internal server error";
    if (message.startsWith("CONFLICT:")) {
      return NextResponse.json(
        { success: false, error: message.slice("CONFLICT:".length) },
        { status: 409 }
      );
    }
    const status = message.includes("privileges required") ? 403 : 500;
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
