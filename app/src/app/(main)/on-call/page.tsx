import { notFound } from "next/navigation";

import { OnCallTabs } from "@/components/on-call/on-call-tabs";
import { PageBreadcrumbs } from "@/components/page-breadcrumbs";
import { Card, CardContent } from "@/components/ui/card";
import { onCallEnabled } from "@/lib/on-call/manage";
import { requireProjectContext } from "@/lib/project-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";

export const metadata = { title: "On-call | Supercheck" };

export default async function OnCallPage() {
  const context = await requireProjectContext();
  if (!checkPermissionWithContext("sre_incident", "view", context) || !(await onCallEnabled(context.organizationId))) notFound();
  return (
    <div data-fit-fill="">
      <PageBreadcrumbs items={[{ label: "Home", href: "/" }, { label: "On-call", isCurrentPage: true }]} />
      <Card data-fit-fill="" className="m-4 min-w-0 shadow-sm">
        <CardContent className="p-6">
          <OnCallTabs key={context.project.id} canConfigure={checkPermissionWithContext("sre_incident", "configure", context)} />
        </CardContent>
      </Card>
    </div>
  );
}
