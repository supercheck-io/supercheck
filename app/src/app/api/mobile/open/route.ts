import { NextResponse } from "next/server";
import { z } from "zod";

import { requireMobileDevice } from "@/lib/mobile/device";
import { LINK_KINDS, projectOfLink, type LinkKind } from "@/lib/mobile/open";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { getSelectableProjects } from "@/lib/session";

const query = z.object({ kind: z.enum(Object.keys(LINK_KINDS) as [LinkKind, ...LinkKind[]]), id: z.guid() });

/** Which project a web link opened in the mobile app belongs to. Gone and not allowed get the same answer. */
export async function GET(request: Request) {
  try {
    const current = await requireMobileDevice();
    if (current instanceof NextResponse) return current;
    const parsed = query.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!parsed.success) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const { kind, id } = parsed.data;
    const userId = current.user.id;
    const projects = (await getSelectableProjects(userId)).filter((project) =>
      checkPermissionWithContext(LINK_KINDS[kind], "view", { userId, organizationId: project.organizationId, orgPendingDeletion: false, project: { id: project.id, userRole: project.role ?? "" } }));
    const projectId = await projectOfLink(projects.map((project) => project.id), kind, id);
    if (!projectId) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json({ projectId }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Mobile link error:", error instanceof Error ? error.name : "Unknown error");
    return NextResponse.json({ error: "Could not open this link" }, { status: 500 });
  }
}
