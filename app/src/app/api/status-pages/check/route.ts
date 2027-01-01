import { NextRequest, NextResponse } from "next/server";
import { db } from "@/utils/db";
import { statusPages } from "@/db/schema";
import { eq, or } from "drizzle-orm";
import { z } from "zod";
import { readJsonBody } from "@/lib/http/read-capped-json";
import { addressProblem } from "@/lib/status-pages/address";
import { checkStatusPageLookupRateLimit, getClientIP } from "@/lib/session-security";

const checkSchema = z.object({
  subdomain: z.string().min(1, "Subdomain is required").trim(),
});

async function checkSubdomainAvailability(request: NextRequest, subdomain: string) {
  const limit = await checkStatusPageLookupRateLimit(getClientIP(request.headers));
  if (!limit.allowed) {
    const retryAfter = Math.max(1, Math.ceil(((limit.resetTime ?? Date.now()) - Date.now()) / 1000));
    return NextResponse.json(
      { error: "Too many requests" },
      { status: 429, headers: { "Retry-After": String(retryAfter) } }
    );
  }

  const statusPageResult = await db
    .select({
      status: statusPages.status,
    })
    .from(statusPages)
    .where(or(eq(statusPages.subdomain, subdomain), addressProblem(subdomain) === null ? eq(statusPages.address, subdomain) : undefined))
    .limit(1);

  // A draft answers exactly like a missing page so callers cannot discover unpublished subdomains.
  const page = statusPageResult[0];
  if (!page || page.status !== "published") {
    return NextResponse.json({ error: "Status page not found" }, { status: 404 });
  }

  return NextResponse.json({ status: page.status });
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const subdomain = searchParams.get("subdomain");

  if (!subdomain) {
    return NextResponse.json(
      { error: "Subdomain parameter is required" },
      { status: 400 }
    );
  }

  try {
    return await checkSubdomainAvailability(request, subdomain);
  } catch (error) {
    console.error("Error checking status page subdomain:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const body = read.body;
    const validation = checkSchema.safeParse(body);

    if (!validation.success) {
      return NextResponse.json(
        { error: validation.error.issues[0]?.message || "Invalid request" },
        { status: 400 }
      );
    }

    return await checkSubdomainAvailability(request, validation.data.subdomain);
  } catch (error) {
    console.error("Error checking status page subdomain:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
