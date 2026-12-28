"use client";

import type { ColumnDef } from "@tanstack/react-table";
import Link from "next/link";
import { History } from "lucide-react";

import { DashboardEmptyState } from "@/components/dashboard/dashboard-empty-state";
import { personName } from "@/components/on-call/format";
import type { PanelProps } from "@/components/on-call/on-call-tabs";
import { PanelState } from "@/components/on-call/panel-state";
import { DataTable } from "@/components/sre/data-table/data-table";
import { Metric } from "@/components/sre/incidents/incident-ui";
import { InfoPopover } from "@/components/ui/info-popover";
import { TableBadge, type TableBadgeTone } from "@/components/ui/table-badge";
import { usePageLog, type Page } from "@/hooks/use-on-call";
import { formatTimestamp } from "@/lib/date-utils";
import { useSession } from "@/utils/auth-client";

/** "Sent", never "delivered": Supercheck knows the message left, not that someone saw it. */
const STATUS: Record<string, { label: string; tone: TableBadgeTone }> = {
  sent: { label: "Sent", tone: "success" },
  pending: { label: "Sending", tone: "info" },
  failed: { label: "Failed", tone: "danger" },
  cancelled: { label: "Not needed", tone: "neutral" },
  nobody: { label: "Reached nobody", tone: "warning" },
};
const METHOD: Record<string, string> = { email: "Email", chat: "Channel", push: "Phone", call: "Phone call" };
/** What became of a call. A mailbox that picks up counts as answered, so that one says what matters. */
const CALL: Record<string, { label: string; tone: TableBadgeTone }> = {
  pending: { label: "Calling", tone: "info" },
  sent: { label: "Called", tone: "info" },
  acknowledged: { label: "Acknowledged", tone: "success" },
  answered: { label: "Answered, not acknowledged", tone: "warning" },
  not_answered: { label: "Not answered", tone: "warning" },
  failed: { label: "Call failed", tone: "danger" },
  limit: { label: "Not called, monthly calls used up", tone: "warning" },
  plan: { label: "Not called, not in your plan", tone: "warning" },
};

export function PageStatus({ page }: { page: Page }) {
  if (page.reason) return <TableBadge tone="neutral" compact>Paging stopped</TableBadge>;
  const status = CALL[page.callResult ?? (page.method === "call" ? page.status : "")] ?? STATUS[page.status] ?? { label: page.status, tone: "neutral" as const };
  return <TableBadge tone={status.tone} compact>{page.joinedIncidentNumber ? `Sent together with #${page.joinedIncidentNumber}` : status.label}</TableBadge>;
}
export const paged = (page: Page, currentUserId?: string) => personName(page.person, currentUserId) ?? page.channel?.name ?? "Nobody";
export const methodText = (page: Page) => page.method === null ? "-" : METHOD[page.method] ?? page.method;

const reason = (page: Page) => page.reason ?? (page.quiet ? page.note! : `${why(page)}${page.note ? `. ${page.note}` : ""}`);
const why = (page: Page) => ({ page: `Step ${page.step ?? "-"}`, fallback: "Project admins", shift: "Shift start", upcoming: "Shift coming up", removed: "Shift changed", test: "Test", question: "Still working on this?" } as Record<string, string>)[page.kind] ?? page.kind;

const columns: ColumnDef<Page>[] = [
  { accessorKey: "at", header: "Time", cell: ({ row }) => <span className="whitespace-nowrap tabular-nums">{formatTimestamp(row.original.sentAt ?? row.original.at)}</span> },
  { id: "who", header: "Who", accessorFn: (page) => paged(page), cell: ({ row, table }) => <span className="whitespace-nowrap font-medium">{paged(row.original, (table.options.meta as { currentUserId?: string }).currentUserId)}</span> },
  { id: "reason", header: "Why", accessorFn: reason },
  {
    id: "incident",
    header: "Incident",
    meta: { fill: true },
    accessorFn: (page) => page.incident?.title ?? "",
    cell: ({ row: { original: { incident } } }) => incident
      ? <Link href={`/incidents/${incident.id}`} className="block truncate rounded-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" title={incident.title}>#{incident.number} {incident.title}</Link>
      : <span className="text-muted-foreground">-</span>,
  },
  { id: "method", header: "Sent by", accessorFn: methodText },
  { accessorKey: "status", header: "Status", cell: ({ row }) => <PageStatus page={row.original} /> },
];

export function PageLogPanel({ header }: Pick<PanelProps, "header">) {
  const log = usePageLog();
  const currentUserId = useSession().data?.user?.id;
  return (
    <div className="space-y-4">
      {header()}
      <PanelState query={log} what="The page log">
        {({ pages, stats }) => pages.length === 0 ? (
          <DashboardEmptyState className="min-h-[420px]" title="No pages yet" description="Every page, test and shift notice is listed here, with who got it and when." icon={<History className="h-10 w-10" />} />
        ) : (
          <>
            <section aria-labelledby="oc-stats" className="space-y-2">
              <div className="flex items-center gap-1.5">
                <h2 id="oc-stats" className="text-sm font-semibold">Last 30 days</h2>
                <InfoPopover
                  label="About these numbers"
                  title="Last 30 days"
                  items={[
                    { title: "Time to acknowledge", description: "Half of the acknowledged incidents were acknowledged faster than this." },
                    { title: "Acknowledged", description: "Paged incidents that someone acknowledged." },
                    { title: "Pages sent", description: "Pages to people. Channels are not counted." },
                    { title: "At night", description: "Pages between 22:00 and 07:00 in the schedule's time zone, or in UTC when no schedule was used." },
                  ]}
                />
              </div>
              <dl className="grid grid-cols-2 gap-2 lg:grid-cols-4">
                <Metric label="Time to acknowledge">{stats.medianAcknowledgeMinutes === null ? "-" : stats.medianAcknowledgeMinutes < 1 ? "<1 min" : `${Math.round(stats.medianAcknowledgeMinutes)} min`}</Metric>
                <Metric label="Acknowledged">{stats.acknowledged}</Metric>
                <Metric label="Pages sent">{stats.people.reduce((sum, person) => sum + person.pages, 0)}</Metric>
                <Metric label="At night">{stats.people.reduce((sum, person) => sum + person.nightPages, 0)}</Metric>
              </dl>
              {stats.people.length > 0 && (
                <p className="text-sm text-muted-foreground">
                  Pages per person: {stats.people.map((person) => `${personName(person, currentUserId)} ${person.pages}${person.nightPages ? ` (${person.nightPages} at night)` : ""}`).join(", ")}
                </p>
              )}
            </section>
            <DataTable columns={columns} data={pages} entityLabel="entries" minWidthClassName="min-w-[760px]" meta={{ currentUserId }} />
          </>
        )}
      </PanelState>
    </div>
  );
}
