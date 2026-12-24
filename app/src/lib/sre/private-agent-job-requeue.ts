import { and, not, sql, type SQL } from "drizzle-orm";

import { privateAgentJobs } from "@/db/schema";
import type { db } from "@/utils/db";

type Executor = Pick<typeof db, "update">;

/** An MCP tool call that may change data: automatic calls are limited to tools the server declares read-only. */
const mayChangeData = sql`(${privateAgentJobs.jobSpec} #>> '{filters,mcp,kind}' = 'call_tool' AND ${privateAgentJobs.jobSpec} #>> '{filters,mcp,automatic}' IS DISTINCT FROM 'true') IS TRUE`;

/**
 * Puts jobs whose agent can no longer report a result back in the queue. A tool call that may already have changed
 * something fails instead, because running it again could repeat the change.
 */
export async function requeueInterruptedJobs(executor: Executor, held: SQL | undefined, now: Date) {
  await executor
    .update(privateAgentJobs)
    .set({ status: "failed", completedAt: now, errorCode: "mcp_result_unknown" })
    .where(and(held, mayChangeData));
  await executor
    .update(privateAgentJobs)
    .set({ status: "queued", leaseTokenHash: null, leaseExpiresAt: null, startedAt: null })
    .where(and(held, not(mayChangeData)));
}
