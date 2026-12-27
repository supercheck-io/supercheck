"use client";

import { useId, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  ArrowRightLeft,
  Bell,
  CircleCheck,
  CircleDot,
  HeartPulse,
  Loader2,
  MessageSquare,
  Pencil,
  RotateCcw,
  Siren,
  Sparkles,
  TriangleAlert,
  UserCheck,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";

import { draftSreStatusUpdate } from "@/actions/sre-status-update-draft";
import { addSreIncidentUpdate, type SreIncidentTimelineItem, type SreIncidentTimelineRefs } from "@/actions/sre-incident-lifecycle";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { formatAgo, useNow } from "@/components/sre/incidents/incident-age";
import { formatTimestamp } from "@/lib/date-utils";
import { IconTile, SectionTitle, toneButton, type IconTone } from "@/components/sre/incidents/incident-ui";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { UserCell } from "@/components/ui/user-cell";
import { useSreIncidentTimeline } from "@/hooks/use-sre";
import { useProjectContext } from "@/hooks/use-project-context";
import { getSreIncidentDetailQueryKey, getSreIncidentTimelineQueryKey } from "@/lib/sre/query-keys";
import { describeTimelineEvent } from "@/lib/sre/incident-timeline-format";
import { describeNotificationEvent } from "@/lib/sre/incident-notification-event";

export { aiFindingHeadline, describeTimelineEvent } from "@/lib/sre/incident-timeline-format";

const STATE_VISUAL: Record<string, { icon: LucideIcon; tone: IconTone }> = {
  acknowledged: { icon: UserCheck, tone: "amber" },
  still_on_it: { icon: UserCheck, tone: "amber" },
  resolved: { icon: CircleCheck, tone: "emerald" },
  recovered: { icon: HeartPulse, tone: "emerald" },
  source_recovered: { icon: HeartPulse, tone: "slate" },
  reopened: { icon: RotateCcw, tone: "rose" },
  failure_returned: { icon: RotateCcw, tone: "rose" },
  assigned: { icon: ArrowRightLeft, tone: "slate" },
  commander_changed: { icon: ArrowRightLeft, tone: "slate" },
  alert_correlated: { icon: Bell, tone: "amber" },
  incident_updated: { icon: Pencil, tone: "slate" },
  manual_incident_created: { icon: Siren, tone: "rose" },
  resources_affected: { icon: Activity, tone: "slate" },
  status_page_post_failed: { icon: TriangleAlert, tone: "rose" },
  paging_suppressed_maintenance: { icon: Bell, tone: "slate" },
  created_from_alert_history: { icon: Siren, tone: "rose" },
  created_from_background_alert_triage: { icon: Siren, tone: "rose" },
  triage_failed: { icon: TriangleAlert, tone: "rose" },
  triage_skipped: { icon: TriangleAlert, tone: "amber" },
};

/** Icon and colour for a timeline row, so the kind of event reads before its text. */
export function timelineEventVisual(event: Pick<SreIncidentTimelineItem, "eventType" | "eventData">): { icon: LucideIcon; tone: IconTone } {
  const data = event.eventData ?? {};
  if (event.eventType === "comment") return { icon: MessageSquare, tone: "blue" };
  if (event.eventType === "ai_finding") {
    return typeof data.type === "string" && data.type.endsWith("_failed")
      ? { icon: TriangleAlert, tone: "rose" }
      : { icon: Sparkles, tone: "violet" };
  }
  if (event.eventType === "notification") {
    return describeNotificationEvent(data).warning ? { icon: TriangleAlert, tone: "amber" } : { icon: Bell, tone: "slate" };
  }
  if (event.eventType === "state_change" && typeof data.state === "string" && STATE_VISUAL[data.state]) {
    return STATE_VISUAL[data.state]!;
  }
  return { icon: CircleDot, tone: "slate" };
}

const TIMELINE_COLLAPSED = 20;
// getSreIncidentTimeline returns at most this many of the newest events.
const TIMELINE_FETCH_LIMIT = 500;

type PublicStatus = "investigating" | "identified" | "monitoring" | "resolved";
const KEEP_STATUS = "keep";
const PUBLIC_STATUSES: Array<{ value: PublicStatus; label: string }> = [
  { value: "investigating", label: "Investigating" },
  { value: "identified", label: "Identified" },
  { value: "monitoring", label: "Monitoring" },
  { value: "resolved", label: "Resolved" },
];

/** Who is emailed, from each post's own notify setting. */
function notifyNote(posts: Array<{ deliverNotifications: boolean }>) {
  if (posts.every((post) => post.deliverNotifications)) return "subscribers are emailed";
  if (posts.every((post) => !post.deliverNotifications)) return "subscribers are not emailed";
  return "subscribers are emailed where the post has notifications on";
}

export function IncidentTimeline({
  incidentId,
  canUpdate,
  live = true,
  statusPagePosts = [],
}: {
  incidentId: string;
  canUpdate: boolean;
  /** Keep loading new entries: the incident is open or an investigation runs. */
  live?: boolean;
  /** Open public incidents linked to this incident; empty when the user may not update status pages. */
  statusPagePosts?: Array<{ statusPageName: string; deliverNotifications: boolean }>;
}) {
  const canPostToStatusPage = statusPagePosts.length > 0;
  const id = useId();
  const { projectId } = useProjectContext();
  const queryClient = useQueryClient();
  const query = useSreIncidentTimeline(incidentId, live);
  const now = useNow();
  const [text, setText] = useState("");
  const [pending, setPending] = useState(false);
  const [postToStatusPage, setPostToStatusPage] = useState(false);
  const [publicStatus, setPublicStatus] = useState<PublicStatus | typeof KEEP_STATUS>(KEEP_STATUS);
  const [drafting, setDrafting] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const events = query.data?.success ? query.data.events : [];
  const refs = query.data?.success ? query.data.refs : undefined;

  // Only fills the box: the person edits it and presses Add note.
  const draft = async () => {
    if (drafting || pending) return;
    setDrafting(true);
    const result = await draftSreStatusUpdate({ incidentId }).catch(() => null).finally(() => setDrafting(false));
    if (!result?.success) {
      toast.error(result?.error ?? "Failed to draft an update");
      return;
    }
    setText(result.text);
  };

  const post = async () => {
    if (pending || drafting || !text.trim()) return;
    setPending(true);
    const result = await addSreIncidentUpdate({
      incidentId,
      text,
      ...(canPostToStatusPage && postToStatusPage
        ? { postToStatusPage: true, ...(publicStatus !== KEEP_STATUS ? { statusPageStatus: publicStatus } : {}) }
        : {}),
    })
      .catch(() => null)
      .finally(() => setPending(false));
    if (!result?.success) {
      toast.error(result?.error ?? "Failed to add note");
      return;
    }
    if (result.warning) toast.warning(result.warning);
    setText("");
    setPostToStatusPage(false);
    setPublicStatus(KEEP_STATUS);
    // Posting a note also makes the author a watcher, which the header reads from the detail query.
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: getSreIncidentTimelineQueryKey(projectId, incidentId) }),
      queryClient.invalidateQueries({ queryKey: getSreIncidentDetailQueryKey(projectId, incidentId) }),
    ]);
  };

  return (
    <Card data-testid="incident-timeline" className="shadow-none flex flex-col gap-4 py-4">
      <CardHeader className="shrink-0 px-4 py-0">
        {/* No count at the fetch cap, where it would understate the total. */}
        <SectionTitle as="h2" icon={Activity} tone="blue" count={events.length > 0 && events.length < TIMELINE_FETCH_LIMIT ? events.length : undefined}>
          Activity
        </SectionTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 px-4 pb-0">
        {canUpdate && (
          <div className="flex shrink-0 flex-col gap-2">
          <div className="flex items-end gap-2">
            <Label htmlFor={id} className="sr-only">
              Add a note
            </Label>
            <Textarea
              id={id}
              value={text}
              onChange={(event) => setText(event.target.value)}
              maxLength={2000}
              rows={1}
              disabled={pending || drafting}
              placeholder="Add a note for your team..."
              className="min-h-9 max-h-24 resize-none py-2"
            />
            <Button size="sm" onClick={post} disabled={pending || drafting || !text.trim()}>
              {pending && <Loader2 className="h-4 w-4 animate-spin" />}
              Add note
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <Button type="button" variant="outline" size="sm" className={`px-2 ${toneButton("violet")}`} onClick={draft} disabled={drafting || pending}>
            {drafting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
            Draft customer update with AI
          </Button>
          {canPostToStatusPage && (
            <label className="flex items-center gap-2 text-sm text-muted-foreground" title={statusPagePosts.map((post) => post.statusPageName).join(", ")}>
              <Checkbox checked={postToStatusPage} onCheckedChange={(checked) => setPostToStatusPage(checked === true)} disabled={pending} />
              {statusPagePosts.length === 1 ? "Also post to status page" : `Also post to ${statusPagePosts.length} status pages`} ({notifyNote(statusPagePosts)})
            </label>
          )}
          {canPostToStatusPage && postToStatusPage && (
            <Select value={publicStatus} onValueChange={(value) => setPublicStatus(value as PublicStatus | typeof KEEP_STATUS)} disabled={pending}>
              <SelectTrigger className="h-7 w-auto gap-1.5 px-2 text-sm" aria-label="Public status">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={KEEP_STATUS}>Keep public status</SelectItem>
                {PUBLIC_STATUSES.map((option) => (
                  <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          </div>
          </div>
        )}
        <div>
          {query.isPending ? (
            <p role="status" className="text-sm text-muted-foreground">Loading timeline...</p>
          ) : (query.isError && !query.data) || (query.data && !query.data.success) ? (
            <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
              <span>{query.data && !query.data.success ? query.data.error : "Could not load the timeline."}</span>
              <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>
                Retry
              </Button>
            </div>
          ) : events.length === 0 ? (
            <p className="text-sm text-muted-foreground">No activity yet.</p>
          ) : (
            <ol>
              {(showAll ? events : events.slice(0, TIMELINE_COLLAPSED)).map((event, index, shown) => {
                const { title, body } = describeTimelineEvent(event, refs);
                const visual = timelineEventVisual(event);
                const last = index === shown.length - 1;
                return (
                  <li key={event.id} className="relative flex gap-3 pb-4 last:pb-0">
                    {/* The rail joins each icon to the next row. */}
                    {!last && <span aria-hidden="true" className="absolute left-3 top-7 bottom-0 w-px -translate-x-1/2 bg-border" />}
                    <IconTile icon={visual.icon} tone={visual.tone} className="relative z-10 rounded-full" />
                    <div className="min-w-0 flex-1 pt-0.5">
                      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                        <span className="text-sm font-medium">{title}</span>
                        <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-xs text-muted-foreground">
                          {event.actorName ? (
                            <UserCell name={event.actorName} image={event.actorImage} avatarClassName="h-4 w-4" className="text-xs" />
                          ) : (
                            event.actorType === "agent" ? "AI" : "System"
                          )}
                          <span aria-hidden="true">·</span>
                          <time
                            className="shrink-0 whitespace-nowrap"
                            dateTime={new Date(event.createdAt).toISOString()}
                            title={formatTimestamp(event.createdAt)}
                            suppressHydrationWarning
                          >
                            {formatAgo(event.createdAt, now)}
                          </time>
                        </span>
                      </div>
                      {body && <p className="mt-0.5 whitespace-pre-wrap break-words text-sm text-muted-foreground">{body}</p>}
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
          {events.length > TIMELINE_COLLAPSED && (
            <Button type="button" variant="link" size="sm" className="mt-2 h-auto px-0 text-muted-foreground" aria-expanded={showAll} onClick={() => setShowAll((value) => !value)}>
              {showAll
                ? "Show fewer"
                : events.length >= TIMELINE_FETCH_LIMIT
                  ? `Show the ${events.length} most recent events`
                  : `Show all ${events.length} events`}
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
