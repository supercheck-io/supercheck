import { notFound } from "next/navigation";

import { ScheduleDetail } from "@/components/on-call/schedule-detail";
import { PageBreadcrumbs } from "@/components/page-breadcrumbs";
import { Card, CardContent } from "@/components/ui/card";
import { onCallEnabled } from "@/lib/on-call/manage";
import { requireProjectContext } from "@/lib/project-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { isUuid } from "@/lib/uuid";

export const metadata = { title: "On-call schedule | Supercheck" };

export default async function OnCallSchedulePage({ params }: { params: Promise<{ id: string }> }) {
  const [{ id }, context] = await Promise.all([params, requireProjectContext()]);
  if (!isUuid(id) || !checkPermissionWithContext("sre_incident", "view", context) || !(await onCallEnabled(context.organizationId))) notFound();
  return (
    <div>
      <PageBreadcrumbs items={[{ label: "Home", href: "/" }, { label: "On-call", href: "/on-call" }, { label: "Schedule", isCurrentPage: true }]} />
      <Card className="m-4 min-w-0 shadow-sm">
        <CardContent className="p-6">
          <ScheduleDetail key={`${context.project.id}:${id}`} id={id} canConfigure={checkPermissionWithContext("sre_incident", "configure", context)} canCover={checkPermissionWithContext("sre_incident", "update", context)} />
        </CardContent>
      </Card>
    </div>
  );
}
