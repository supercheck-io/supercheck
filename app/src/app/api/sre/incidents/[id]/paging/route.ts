import { z } from "zod";

import { onCallRoute } from "@/app/api/on-call/route-handler";
import { escalateNow, incidentPaging, passTo } from "@/lib/on-call/manage";

export const GET = onCallRoute("view", (actor, { id }) => incidentPaging(actor, id!));

const bodySchema = z.union([z.strictObject({ action: z.literal("escalate"), position: z.number() }), z.strictObject({ action: z.literal("pass"), userId: z.string() })]);

export const POST = onCallRoute("update", async (actor, { id }, body) => {
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) return { ok: false, code: "invalid", error: 'Send {"action":"escalate","position":n} or {"action":"pass","userId":"..."}' };
  return parsed.data.action === "escalate" ? escalateNow(actor, id!, parsed.data.position) : passTo(actor, id!, parsed.data.userId);
}, { body: true });
