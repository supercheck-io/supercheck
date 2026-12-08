import { NextRequest, NextResponse } from "next/server";
import { desc, ne } from "drizzle-orm";
import { requireAdmin } from "@/lib/admin";
import { getCurrentUser } from "@/lib/session";
import { adminDeniedResponse } from "@/lib/admin-errors";
import { db } from "@/utils/db";
import { deletionJobs } from "@/db/schema";
import { logAdminEvent } from "@/lib/audit-logger";
import { isUuid } from "@/lib/uuid";
import { retryFailedDeletion } from "@/lib/deletion/jobs";
import { triggerDeletion } from "@/lib/deletion/queue";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";

/** Super admin: unfinished and failed background purges (ids and counters only; no tenant content). */
export async function GET() {
  try {
    await requireAdmin();
    const rows = await db.select({
      id: deletionJobs.id, scope: deletionJobs.scope, targetId: deletionJobs.targetId, organizationId: deletionJobs.organizationId, state: deletionJobs.state,
      phase: deletionJobs.phase, cursor: deletionJobs.cursor, attempts: deletionJobs.attempts, nextAttemptAt: deletionJobs.nextAttemptAt,
      heartbeatAt: deletionJobs.heartbeatAt, lastError: deletionJobs.lastError, createdAt: deletionJobs.createdAt, startedAt: deletionJobs.startedAt,
    }).from(deletionJobs).where(ne(deletionJobs.state, "completed")).orderBy(desc(deletionJobs.createdAt)).limit(200);
    return NextResponse.json({ data: rows });
  } catch (error) {
    const denied = adminDeniedResponse(error);
    if (denied) return denied;
    console.error("[ADMIN] deletion jobs list failed:", error);
    return NextResponse.json({ error: "Failed to list deletion jobs" }, { status: 500 });
  }
}

/** Super admin: give a failed purge a fresh attempt budget. */
export async function POST(request: NextRequest) {
  try {
    await requireAdmin();
    const originError = requireSessionSameOrigin(request);
    if (originError) return originError;
    const admin = await getCurrentUser();
    if (!admin) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const body = read.body as { id?: unknown } | null;
    if (!body || typeof body.id !== "string" || !isUuid(body.id)) return NextResponse.json({ error: "A deletion job id is required" }, { status: 400 });
    // The retry and its audit record commit together, so a purge is never re-queued without a record.
    const retried = await db.transaction(async (tx) => {
      if (!(await retryFailedDeletion(body.id as string, tx))) return false;
      await logAdminEvent(admin.id, "deletion_job_retried", undefined, "deletion_job", body.id as string, undefined, tx);
      return true;
    });
    if (!retried) return NextResponse.json({ error: "Only a failed deletion job can be retried" }, { status: 409 });
    await triggerDeletion(body.id);
    return NextResponse.json({ success: true });
  } catch (error) {
    const denied = adminDeniedResponse(error);
    if (denied) return denied;
    console.error("[ADMIN] deletion job retry failed:", error);
    return NextResponse.json({ error: "Failed to retry deletion job" }, { status: 500 });
  }
}
