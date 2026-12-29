import { notFound } from "next/navigation";

import { OnCallTabs } from "@/components/on-call/on-call-tabs";
import { PagingOffNotice } from "@/components/on-call/paging-off-notice";
import { PageBreadcrumbs } from "@/components/page-breadcrumbs";
import { Card, CardContent } from "@/components/ui/card";
import { canManageSchedules } from "@/lib/on-call/manage";
import { hasOnCall } from "@/lib/on-call/plan";
import { requirePageContext } from "@/lib/require-page-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";

export const metadata = { title: "On-call | Supercheck" };

export default async function OnCallPage() {
  const context = await requirePageContext("/on-call");
  if (!checkPermissionWithContext("sre_incident", "view", context)) notFound();
  const paging = await hasOnCall(context.organizationId);
  return (
    <div data-fit-fill="">
      <PageBreadcrumbs items={[{ label: "Home", href: "/" }, { label: "On-call", isCurrentPage: true }]} />
      {!paging && <PagingOffNotice isOwner={context.project.userRole === "org_owner"} />}
      <Card data-fit-fill="" className="m-4 min-w-0 shadow-sm">
        <CardContent className="p-6">
          <OnCallTabs key={context.project.id} canConfigure={checkPermissionWithContext("sre_incident", "configure", context)} canManage={canManageSchedules(context)} paging={paging} projectName={context.project.name} />
        </CardContent>
      </Card>
    </div>
  );
}
