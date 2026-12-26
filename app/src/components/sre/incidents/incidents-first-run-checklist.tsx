"use client";

import Link from "next/link";
import { Siren } from "lucide-react";

import { DashboardEmptyState } from "@/components/dashboard/dashboard-empty-state";
import { Button } from "@/components/ui/button";
import { useProjectContext } from "@/hooks/use-project-context";
import { checkRolePermissionsClient } from "@/lib/rbac/permissions-client";

export function IncidentsFirstRunChecklist() {
  const { currentProject, loading: projectLoading, error: projectError } = useProjectContext();
  const canDeclare = Boolean(
    !projectLoading &&
      !projectError &&
      currentProject?.userRole &&
      checkRolePermissionsClient(currentProject.userRole, { sre_incident: ["create"] }),
  );
  return (
    <DashboardEmptyState
      className="min-h-[420px]"
      title="No incidents"
      description={
        canDeclare
          ? "Incidents open automatically when a monitor alert fires. You can also declare one manually."
          : "Incidents open automatically when a monitor alert fires and show what broke here. Ask a project editor or administrator to declare one."
      }
      icon={<Siren className="h-10 w-10" aria-hidden="true" />}
      action={
        canDeclare ? (
          <Button asChild data-testid="incidents-first-run">
            <Link href="/notifications">Set up alerts</Link>
          </Button>
        ) : undefined
      }
    />
  );
}
