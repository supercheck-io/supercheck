import { z } from "zod";

import { onCallRoute } from "@/app/api/on-call/route-handler";
import { escalateNow, incidentPaging, passTo } from "@/lib/on-call/manage";

export const GET = onCallRoute("view", (actor, { id }) => incidentPaging(actor, id!));

/** The step on screen, so that an old screen never moves a newer page on. */
const runId = z.string().guid().optional();
const bodySchema = z.union([
  z.strictObject({ action: z.literal("escalate"), position: z.number(), runId }),
  z.strictObject({ action: z.literal("pass"), userId: z.string(), runId, position: z.number().int().min(0).max(32_767).optional() }),
]);

export const POST = onCallRoute("update", async (actor, { id }, body) => {
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) return { ok: false, code: "invalid", error: 'Send {"action":"escalate","position":n} or {"action":"pass","userId":"..."}, with the runId and position you read' };
  const { data } = parsed;
  return data.action === "escalate" ? escalateNow(actor, id!, data.position, data.runId) : passTo(actor, id!, data.userId, { runId: data.runId, position: data.position });
}, { body: true });
