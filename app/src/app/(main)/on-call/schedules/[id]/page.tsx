import { notFound } from "next/navigation";

import { ScheduleDetail } from "@/components/on-call/schedule-detail";
import { PageBreadcrumbs } from "@/components/page-breadcrumbs";
import { Card, CardContent } from "@/components/ui/card";
import { canManageSchedules } from "@/lib/on-call/manage";
import { requirePageContext } from "@/lib/require-page-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { isUuid } from "@/lib/uuid";

export const metadata = { title: "On-call schedule | Supercheck" };

export default async function OnCallSchedulePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const context = await requirePageContext(`/on-call/schedules/${id}`);
  if (!isUuid(id) || !checkPermissionWithContext("sre_incident", "view", context)) notFound();
  return (
    <div data-fit-viewport className="flex flex-1 flex-col">
      <PageBreadcrumbs items={[{ label: "Home", href: "/" }, { label: "On-call", href: "/on-call" }, { label: "Schedule", isCurrentPage: true }]} />
      <Card className="m-4 flex min-w-0 flex-1 flex-col shadow-sm">
        <CardContent className="flex flex-1 flex-col p-6">
          <ScheduleDetail key={`${context.project.id}:${id}`} id={id} canManage={canManageSchedules(context)} />
        </CardContent>
      </Card>
    </div>
  );
}
