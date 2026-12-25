"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { SUPER_ADMIN_ORGS_QUERY_KEY } from "@/hooks/use-super-admin";
import { AdminDataTable } from "./admin-data-table";
import { OrgTableToolbar } from "./org-table-toolbar";
import { createOrgColumns, AdminOrganization } from "./org-columns";

interface OrgTableProps {
  organizations: AdminOrganization[];
}

export function OrgTable({ organizations }: OrgTableProps) {
  const queryClient = useQueryClient();
  const [toggling, setToggling] = React.useState<AdminOrganization | null>(null);
  const columns = React.useMemo(() => createOrgColumns(setToggling), []);
  const turnOn = !toggling?.onCallEnabledAt;

  const toggle = async (organization: AdminOrganization) => {
    try {
      const response = await fetch(`/api/admin/organizations/${organization.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ onCall: turnOn }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) throw new Error(result?.error);
      toast.success(`On-call is ${turnOn ? "on" : "off"} for ${organization.name}`);
      await queryClient.invalidateQueries({ queryKey: SUPER_ADMIN_ORGS_QUERY_KEY });
    } catch (error) {
      toast.error((error instanceof Error && error.message) || "On-call could not be changed");
    }
  };

  return (
    <>
      <AdminDataTable
        columns={columns}
        data={organizations}
        toolbar={OrgTableToolbar}
        itemName="organizations"
        meta={{
          globalFilterColumns: ["name", "ownerEmail"],
        }}
      />
      <AlertDialog open={toggling !== null} onOpenChange={(open) => !open && setToggling(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Turn {turnOn ? "on" : "off"} on-call for “{toggling?.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              {turnOn
                ? "Members see On-call in the sidebar. New incidents page people through their escalation policies, if they have any."
                : "Pages in progress stop now, and new incidents page nobody. Schedules and policies are kept."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => toggling && void toggle(toggling)}>Turn {turnOn ? "on" : "off"}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
