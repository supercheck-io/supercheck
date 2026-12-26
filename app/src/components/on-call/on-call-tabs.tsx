"use client";

import type { ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { CalendarClock, History, ListOrdered } from "lucide-react";

import { PageLogPanel } from "@/components/on-call/page-log-panel";
import { PoliciesPanel } from "@/components/on-call/policies-panel";
import { SchedulesPanel } from "@/components/on-call/schedules-panel";
import { PageHeader } from "@/components/shared/page-header";
import { SectionTabs } from "@/components/shared/section-tabs";
import { InfoPopover } from "@/components/ui/info-popover";
import { Tabs, TabsContent } from "@/components/ui/tabs";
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

/** The On-call page: schedules, escalation policies (?tab=policies) and the page log (?tab=log). */
export function OnCallTabs({ canConfigure, canManage }: Omit<PanelProps, "header">) {
  const router = useRouter();
  const pathname = usePathname();
  const requested = useSearchParams().get("tab");
  const tab = TABS.some(({ value }) => value === requested) ? requested! : "schedules";
  const select = (value: string) => router.replace(value === "schedules" ? pathname : `${pathname}?tab=${value}`, { scroll: false });

  const header = (action?: ReactNode) => (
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
      actions={<><SectionTabs tabs={TABS} value={tab} onValueChange={select} />{action}</>}
    />
  );
  return (
    <Tabs value={tab} onValueChange={select} activationMode="manual">
      <TabsContent value="schedules" className="mt-0"><SchedulesPanel canConfigure={canConfigure} canManage={canManage} header={header} /></TabsContent>
      <TabsContent value="policies" className="mt-0"><PoliciesPanel canConfigure={canConfigure} canManage={canManage} header={header} /></TabsContent>
      <TabsContent value="log" className="mt-0"><PageLogPanel header={header} /></TabsContent>
    </Tabs>
  );
}
