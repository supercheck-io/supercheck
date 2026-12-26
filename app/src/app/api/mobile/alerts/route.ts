import { and, desc, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";

import { mobileAlerts, projects } from "@/db/schema";
import { requireMobileDevice } from "@/lib/mobile/device";
import { getSelectableProjects } from "@/lib/session";
import { db } from "@/utils/db";

const LIMIT = 100;

/** The person's alerts, newest first (the sweep removes them after 7 days), from every project they can still open. */
export async function GET() {
  try {
    const current = await requireMobileDevice();
    if (current instanceof NextResponse) return current;
    const projectIds = (await getSelectableProjects(current.user.id)).map((project) => project.id);
    const alerts = projectIds.length
      ? await db
          .select({
            id: mobileAlerts.id,
            kind: mobileAlerts.kind,
            event: mobileAlerts.event,
            targetId: mobileAlerts.targetId,
            projectId: mobileAlerts.projectId,
            projectName: projects.name,
            title: mobileAlerts.title,
            body: mobileAlerts.body,
            severity: mobileAlerts.severity,
            createdAt: mobileAlerts.createdAt,
          })
          .from(mobileAlerts)
          .innerJoin(projects, eq(projects.id, mobileAlerts.projectId))
          .where(and(eq(mobileAlerts.userId, current.user.id), inArray(mobileAlerts.projectId, projectIds)))
          .orderBy(desc(mobileAlerts.createdAt))
          .limit(LIMIT)
      : [];
    return NextResponse.json({ alerts }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Mobile alerts error:", error instanceof Error ? error.name : "Unknown error");
    return NextResponse.json({ error: "Could not load your alerts" }, { status: 500 });
  }
}
