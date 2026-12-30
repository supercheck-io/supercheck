import { PageBreadcrumbs } from "@/components/page-breadcrumbs";
import {
  CreatePageContent,
  type QuickCreateCapabilities,
} from "@/components/create/create-page-content";
import { Card, CardContent } from "@/components/ui/card";
import { requirePageContext } from "@/lib/require-page-context";
import { shellCapabilities } from "@/lib/create-capabilities";

export default async function CreatePage() {
  const breadcrumbs = [
    { label: "Home", href: "/" },
    { label: "Create", isCurrentPage: true },
  ];
  const context = await requirePageContext("/create");
  const capabilities: QuickCreateCapabilities = shellCapabilities(context);

  return (
    <div data-fit-fill className="flex flex-1 flex-col">
      <PageBreadcrumbs items={breadcrumbs} />
      <Card data-fit-fill className="shadow-sm hover:shadow-md transition-shadow duration-200 m-4 flex-1">
        <CardContent>
          <CreatePageContent capabilities={capabilities} />
        </CardContent>
      </Card>
    </div>
  );
}
