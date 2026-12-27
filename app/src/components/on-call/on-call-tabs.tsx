"use client";

import type { ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { CalendarClock, History, ListOrdered } from "lucide-react";

import { OnCallIntro, OnCallTest, setupPolicy } from "@/components/on-call/on-call-setup";
import { PageLogPanel } from "@/components/on-call/page-log-panel";
import { PoliciesPanel } from "@/components/on-call/policies-panel";
import { SchedulesPanel } from "@/components/on-call/schedules-panel";
import { PageHeader } from "@/components/shared/page-header";
import { SectionTabs } from "@/components/shared/section-tabs";
import { InfoPopover } from "@/components/ui/info-popover";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { usePolicies, useSchedules } from "@/hooks/use-on-call";
import { NAV } from "@/lib/nav-areas";

const TABS = [
  { value: "schedules", label: "Schedules", icon: CalendarClock },
  { value: "policies", label: "Escalation policies", icon: ListOrdered },
  { value: "log", label: "Page log", icon: History },
];

export type PanelProps = {
  /** Policies and severities of this project. */
  canConfigure: boolean;
  /** Schedules, which every project shares. */
  canManage: boolean;
  /** The page title row with the tabs; `action` is the panel's own create button. */
  header: (action?: ReactNode) => ReactNode;
};

/** The On-call page: schedules, escalation policies (?tab=policies) and the page log (?tab=log). Before anything is set up it explains on-call and offers the short form instead; ?setup=1 leads on to the test page. */
export function OnCallTabs({ canConfigure, canManage, paging, projectName }: Omit<PanelProps, "header"> & { /** The plan includes on-call. */ paging: boolean; projectName: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const requested = params.get("tab");
  const policies = usePolicies().data?.policies;
  const schedules = useSchedules().data?.schedules;
  const tab = TABS.some(({ value }) => value === requested) ? requested! : "schedules";
  const select = (value: string) => router.replace(`${pathname}?tab=${value}`, { scroll: false });

  const header = (action?: ReactNode, tabs = true) => (
    <PageHeader
      title={NAV.onCall.title}
      icon={NAV.onCall.icon}
      tone={NAV.onCall.tone}
      description="Who Supercheck pages when an incident needs someone"
      titleAdornment={
        <InfoPopover
          label="About on-call"
          title="How on-call works"
          items={[
            { icon: CalendarClock, title: "Schedules", description: "Who is on call, and when. Shared by every project in the organization." },
            { icon: ListOrdered, title: "Escalation policies", description: "Who is paged first, and who is next when nobody acknowledges. Each project has its own." },
            { icon: History, title: "Page log", description: "The latest pages, tests and shift notices, with who got them and whether they went out." },
          ]}
          learnMoreHref="https://supercheck.io/docs/app/investigate/on-call"
        />
      }
      actions={tabs ? <><SectionTabs tabs={TABS} value={tab} onValueChange={select} />{action}</> : undefined}
    />
  );
  if (!requested && policies && schedules) {
    if (!policies.length && !schedules.length) return <div className="space-y-6">{header(undefined, false)}<OnCallIntro canSetUp={canManage} paging={paging} projectName={projectName} onSaved={() => router.replace(`${pathname}?setup=1`, { scroll: false })} /></div>;
    const made = params.has("setup") && canConfigure ? setupPolicy(policies, schedules) : null;
    if (made) return <div className="space-y-6">{header(undefined, false)}<OnCallTest {...made} projectName={projectName} /></div>;
  }
  return (
    <Tabs value={tab} onValueChange={select} activationMode="manual">
      <TabsContent value="schedules" className="mt-0"><SchedulesPanel canConfigure={canConfigure} canManage={canManage} header={header} /></TabsContent>
      <TabsContent value="policies" className="mt-0"><PoliciesPanel canConfigure={canConfigure} canManage={canManage} header={header} /></TabsContent>
      <TabsContent value="log" className="mt-0"><PageLogPanel header={header} /></TabsContent>
    </Tabs>
  );
}
