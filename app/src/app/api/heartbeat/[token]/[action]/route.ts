import { z } from "zod";
import { handleHeartbeatPing } from "@/lib/heartbeat/ping-handler";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ token: string; action: string }> };

/** `start`, `fail`, or an exit code written as plain digits (no sign, no leading zeros): 0 is a success ping, 1-255 a failure. */
const actionSchema = z.union([
  z.enum(["start", "fail"]).transform((kind) => ({ kind, exitCode: undefined })),
  z
    .string()
    .regex(/^(0|[1-9]\d{0,2})$/)
    .transform(Number)
    .pipe(z.number().int().min(0).max(255))
    .transform((exitCode) => ({ kind: exitCode === 0 ? ("ping" as const) : ("fail" as const), exitCode })),
]);

async function ping(request: Request, { params }: Ctx) {
  const { token, action } = await params;
  const parsed = actionSchema.safeParse(action);
  if (!parsed.success) {
    return new Response(request.method === "HEAD" ? null : "Not Found", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
  return handleHeartbeatPing(request, token, parsed.data.kind, parsed.data.exitCode);
}

export { ping as GET, ping as POST, ping as HEAD };
