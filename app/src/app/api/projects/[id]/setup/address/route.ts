import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { addressProblem } from "@/lib/first-run/address";
import { setupUrlSchema } from "@/lib/setup/draft-schema";
import { guardProject, readJsonBody } from "@/lib/setup/route-guard";
import { checkSetupAddressRateLimit } from "@/lib/sre/sre-rate-limiter";

const bodySchema = z.object({ url: setupUrlSchema }).strict();

/** Checks the address on the first setup form before anything is saved. 422 carries the reason to show under the field. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const guard = await guardProject(request, (await params).id, { resource: "monitor", action: "create" }, checkSetupAddressRateLimit);
    if (guard instanceof NextResponse) return guard;
    const raw = await readJsonBody(request);
    if (raw instanceof NextResponse) return raw;
    const parsed = bodySchema.safeParse(raw.body);
    if (!parsed.success) return NextResponse.json({ error: "Enter a full web address, such as https://example.com." }, { status: 422 });
    const problem = await addressProblem(parsed.data.url);
    return problem ? NextResponse.json({ error: problem }, { status: 422 }) : NextResponse.json({ url: parsed.data.url });
  } catch (error) {
    console.error("Error checking the setup address:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
