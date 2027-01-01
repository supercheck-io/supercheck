import { getSreServices } from "@/actions/sre-services";
import { Card, CardContent } from "@/components/ui/card";
import { PageBreadcrumbs } from "@/components/page-breadcrumbs";
import { ServiceCatalog } from "@/components/sre/services/service-catalog";
import { getServiceHealthStates } from "@/lib/command-center/load";
import { requirePageContext } from "@/lib/require-page-context";
import { getSreOnboardingStatus } from "@/lib/server-actions/sre-onboarding";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { cn } from "@/lib/utils";

export const metadata = { title: "Services | Supercheck" };

export default async function ServicesPage({ searchParams }: { searchParams: Promise<{ view?: string | string[] }> }) {
  const [context, { view }] = await Promise.all([requirePageContext("/services"), searchParams]);
  // The map fills the window on desktop instead of growing the page; the list keeps its fitted page size.
  const isMap = [view].flat()[0] === "map";
  const [result, setup, health] = await Promise.all([getSreServices(), getSreOnboardingStatus(context), getServiceHealthStates({ ...context, isCliAuth: false })]);
  const permissions = {
    canCreate: checkPermissionWithContext("sre_service", "create", context),
    canUpdate: checkPermissionWithContext("sre_service", "update", context),
    canArchive: checkPermissionWithContext("sre_service", "delete", context),
  };

  return (
    <div {...(isMap ? { "data-fit-viewport": "" } : { "data-fit-fill": "" })} className={cn("flex flex-1 flex-col", isMap && "min-h-0")}>
      <PageBreadcrumbs
        items={[
          { label: "Home", href: "/" },
          { label: "Services", isCurrentPage: true },
        ]}
      />
      <Card
        {...(isMap ? {} : { "data-fit-fill": "" })}
        className={cn("m-4 min-w-0 flex-1 overflow-hidden shadow-sm", isMap && "flex min-h-0 flex-col")}
      >
        <CardContent className={cn("p-6", isMap && "flex min-h-0 flex-1 flex-col")}>
          <ServiceCatalog
            key={context.project.id}
            projectId={context.project.id}
            initialServices={result.services}
            health={health}
            loadError={result.success ? null : result.error}
            setupStatus={setup.success ? setup.status : null}
            permissions={permissions}
          />
        </CardContent>
      </Card>
    </div>
  );
}
