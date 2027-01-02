import * as Crypto from "expo-crypto";
import * as Haptics from "expo-haptics";
import { Stack, useLocalSearchParams } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { useState } from "react";
import { StyleSheet, View } from "react-native";

import { useCheckAndWait } from "@/components/check-now";
import { CircleCheck, Ellipsis, ExternalLink, MessageSquare, RefreshCw, UserRound } from "@/components/icons";
import { PagingCard } from "@/components/paging-card";
import { InvestigationCard } from "@/components/investigation-card";
import { Picture } from "@/components/picture";
import { PostStatusSheet } from "@/components/post-status-sheet";
import { MonitorRow, RunRow } from "@/components/rows";
import { Screen } from "@/components/screen";
import { Field, Sheet } from "@/components/sheet";
import { Timeline } from "@/components/timeline";
import { useToast } from "@/components/toast";
import { Badge, Button, ErrorText, Heading, IconButton, List, Row, SwitchRow, Txt } from "@/components/ui";
import { ApiError, unclear } from "@/lib/api";
import { confirmIdentity } from "@/lib/confirm-identity";
import { duration, moment, severity, since } from "@/lib/format";
import { INCIDENT_STATUS, monitorState, SEVERITY_TONE } from "@/lib/labels";
import { useKeptItem } from "@/lib/open-item";
import { acknowledgedText, RESOLVED_TEXT, useAcknowledge, useAddNote, useAssign, useHome, useIncident, useProject, useResolve } from "@/lib/queries";
import { useColors } from "@/lib/theme";
import type { IncidentDetail } from "@/lib/types";
import { useNow } from "@/lib/use-now";

type Open = "more" | "note" | "assign" | "resolve" | "post" | null;

export default function IncidentScreen() {
  useNow();
  const { id } = useLocalSearchParams<{ id: string }>();
  useKeptItem("incident", id);
  const colors = useColors();
  const toast = useToast();
  const { me, can } = useProject();
  const query = useIncident(id);
  const statusPages = useHome().data?.statusPages;
  const [sheet, setSheet] = useState<Open>(null);
  const data = query.data;
  const monitor = data?.trigger.monitor;
  const check = useCheckAndWait(monitor?.id ?? "", monitor?.lastCheckAt);

  const incident = data?.incident;
  const acknowledge = useAcknowledge(id, incident?.openingAt);
  const open = incident !== undefined && incident.displayStatus !== "resolved";
  const status = incident && (INCIDENT_STATUS[incident.displayStatus] ?? { label: "Open", tone: "neutral" as const });
  const mine = incident?.assigneeUserId != null && incident.assigneeUserId === me.data?.user.id;
  const down = monitor ? monitorState(monitor) === "down" : false;
  const linked = data?.statusPageIncidents[0];
  const page = linked ? { id: linked.statusPageId, name: linked.statusPageName } : statusPages?.[0];
  const canPost = open && can.postStatus && page !== undefined;

  // One next step at a time: take it, see if it still fails, close it.
  const next = !open || !can.updateIncidents ? null : !incident.acknowledgedAt ? "acknowledge" : down && can.updateMonitors && monitor?.type !== "heartbeat" ? "check" : "resolve";
  const footer = next || canPost ? (
    <>
      {next === "acknowledge" ? (
        <Button
          primary
          label="Acknowledge"
          busy={acknowledge.isPending}
          onPress={() =>
            acknowledge.mutate(incident?.runId, {
              onSuccess: (result) => {
                void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
                toast.done(acknowledgedText(result));
              },
              onError: toast.failed,
            })
          }
          share
        />
      ) : null}
      {next === "check" ? <Button primary label={check.busy ? "Checking" : "Check now"} icon={RefreshCw} busy={check.busy} onPress={check.start} share /> : null}
      {next === "resolve" ? <Button primary label="Resolve" onPress={() => setSheet("resolve")} share /> : null}
      {canPost ? <Button label="Post update" onPress={() => setSheet("post")} share /> : null}
    </>
  ) : null;

  // A finding comes before the evidence; an offer to look for one comes after it.
  const found = Boolean(incident?.rootCause || incident?.suggestedFix);
  const copilot = data ? <InvestigationCard query={query} data={data} canStart={open && can.investigate === true} /> : null;

  return (
    <Screen query={query} footer={footer}>
      <Stack.Screen
        options={{
          title: incident ? `#${incident.number}` : "Incident",
          headerRight: open && can.updateIncidents ? () => <IconButton label="More actions" icon={Ellipsis} onPress={() => setSheet("more")} /> : undefined,
        }}
      />
      {data && incident && status ? (
        <>
          <Txt kind="title" accessibilityRole="header">{incident.title}</Txt>
          <View style={styles.badges}>
            <Badge {...status} />
            <Badge label={severity(incident.severity)} tone={SEVERITY_TONE[incident.severity] ?? "neutral"} />
            <Txt kind="small" color="mutedText">{incident.resolvedAt ? `Took ${duration(Date.parse(incident.resolvedAt) - Date.parse(incident.createdAt))}` : `${since(incident.createdAt)} so far`}</Txt>
          </View>
          <Txt color="mutedText">{handledBy(data, me.data?.user.id)}</Txt>
          {data.runbooks?.length ? (
            <View style={styles.runbooks}>
              {data.runbooks?.filter((link) => /^https:/i.test(link.url)).map((link, _, links) => (
                <Button key={link.url} label={links.length > 1 ? `Open runbook: ${link.name}` : "Open runbook"} icon={ExternalLink} onPress={() => void WebBrowser.openBrowserAsync(link.url).catch(() => toast.failed(new Error("Could not open the runbook")))} />
              ))}
            </View>
          ) : null}
          {/* The key closes "Someone else" when the incident is handled, so it does not come back by itself after a reopen. */}
          <PagingCard key={open && !incident.acknowledgedAt ? "live" : "handled"} id={id} runId={incident.runId} open={open} needsSomeone={open && !incident.acknowledgedAt} userId={me.data?.user.id} canUpdate={can.updateIncidents} />

          {found ? copilot : null}
          {incident.resolutionSummary && incident.resolutionSummary !== RESOLVED_TEXT ? (
            <>
              <Heading>What fixed it</Heading>
              <Txt selectable>{incident.resolutionSummary}</Txt>
            </>
          ) : null}

          <Trigger data={data} />
          {found ? null : copilot}

          {data.statusPageIncidents.length ? (
            <>
              <Heading>What customers see</Heading>
              <List>{data.statusPageIncidents.map((item, index) => <Row key={item.id} first={index === 0} title={item.statusPageName} detail={item.status[0]!.toUpperCase() + item.status.slice(1)} />)}</List>
            </>
          ) : null}

          {data.timeline.length ? (
            <>
              <Heading>Timeline</Heading>
              <Timeline events={data.timeline} />
            </>
          ) : null}
        </>
      ) : null}

      {data && incident && sheet === "more" ? (
        <Sheet title={`Incident #${incident.number}`} onClose={() => setSheet(null)}>
          <List>
            <Row first title="Add a note" detail="Visible to your team" left={<MessageSquare size={20} color={colors.text} />} onPress={() => setSheet("note")} />
            <Row title={mine ? "Reassign" : "Assign"} detail={incident.assigneeName ? `Assigned to ${mine ? "you" : incident.assigneeName}` : "Nobody is assigned"} left={<UserRound size={20} color={colors.text} />} onPress={() => setSheet("assign")} />
            {next === "resolve" ? null : <Row title="Resolve" detail={down ? "Even though it still fails" : undefined} left={<CircleCheck size={20} color={colors.text} />} onPress={() => setSheet("resolve")} />}
          </List>
          <Button label="Close" onPress={() => setSheet(null)} />
        </Sheet>
      ) : null}
      {sheet === "note" ? <NoteSheet id={id} onClose={() => setSheet(null)} /> : null}
      {data && sheet === "assign" ? <AssignSheet data={data} userId={me.data?.user.id} onClose={() => setSheet(null)} /> : null}
      {data && sheet === "resolve" ? <ResolveSheet data={data} down={down} onClose={() => setSheet(null)} /> : null}
      {page && incident && sheet === "post" ? (
        <PostStatusSheet query={query} page={page} updateOf={linked ? { id: linked.id, name: incident.title, status: linked.status } : null} incident={incident} onClose={() => setSheet(null)} />
      ) : null}
    </Screen>
  );
}

/** Whoever acknowledged has it. An assignee who did not is only assigned, as on Home. */
function handledBy({ incident }: IncidentDetail, userId: string | undefined) {
  const { acknowledgedAt, acknowledgedByUserId: by, assigneeUserId } = incident;
  const resolved = incident.displayStatus === "resolved";
  const assignee = incident.assigneeName && (assigneeUserId === userId ? "you" : incident.assigneeName);
  const stopped = acknowledgedAt && !resolved ? " Reminders have stopped." : "";
  if (acknowledgedAt && by && by !== assigneeUserId) return `${by === userId ? "You" : (incident.acknowledgedByName ?? "Someone")} acknowledged it. It ${resolved ? "was" : "is"} assigned to ${assignee ?? "nobody"}.${stopped}`;
  if (assignee) return `${acknowledgedAt ? "Handled by" : "Assigned to"} ${assignee}.${stopped}`;
  if (resolved) return `Resolved ${moment(incident.resolvedAt)}.`;
  return acknowledgedAt ? "Acknowledged, but nobody is assigned." : "Not acknowledged yet.";
}

/** What opened the incident: a monitor with what its check saw, or a job with its failed run. */
function Trigger({ data }: { data: IncidentDetail }) {
  const { monitor, failure, run } = data.trigger;
  const colors = useColors();
  if (!monitor && !run) return null;
  const picture = failure?.screenshotUrl ?? run?.failures[0]?.screenshotUrl;
  const title = failure?.testTitle ?? run?.failures[0]?.title;
  const message = failure?.message ?? run?.failures[0]?.message ?? run?.reason;
  return (
    <>
      <Heading>What failed</Heading>
      <View style={styles.evidence}>
        {title || message ? (
          <View style={[styles.message, { backgroundColor: colors.card }]}>
            {title ? <Txt kind="strong">{title}</Txt> : null}
            {message ? <ErrorText text={message} muted={Boolean(title)} /> : null}
          </View>
        ) : null}
        {picture ? <Picture path={picture} caption="Screenshot at the moment it failed" /> : null}
        <List>
          {monitor ? <MonitorRow first id={monitor.id} name={monitor.name} type={monitor.type} state={monitorState(monitor)} changedAt={monitor.since} /> : null}
          {run ? <RunRow first={!monitor} id={run.id} name={run.job?.name ?? null} status={run.status} at={run.completedAt ?? run.startedAt} durationMs={run.durationMs} /> : null}
        </List>
      </View>
    </>
  );
}

function NoteSheet({ id, onClose }: { id: string; onClose: () => void }) {
  const toast = useToast();
  const note = useAddNote(id);
  const [text, setText] = useState("");
  const [requestId] = useState(() => Crypto.randomUUID());
  // It may have arrived: a change made now would be lost.
  const lost = unclear(note.error);
  // An answer that arrives after the sheet is gone would leave the person to write it again.
  const close = () => {
    if (!note.isPending) onClose();
  };
  const send = () =>
    note.mutate({ requestId, text: text.trim() }, {
      onSuccess: () => {
        toast.done("Note added");
        onClose();
      },
      onError: toast.failed,
    });
  return (
    <Sheet title="Add a note" text="Your team sees it on the timeline." onClose={close}>
      <Field label="Note" value={text} onChangeText={setText} multiline autoFocus maxLength={2000} editable={!note.isPending && !lost} />
      {lost ? <Txt kind="small" color="warningText" accessibilityRole="alert">We could not confirm that this was added. If it did arrive, trying again does not add it twice.</Txt> : null}
      <Button primary label={lost ? "Try again" : "Add note"} busy={note.isPending} disabled={!text.trim()} onPress={send} />
      <Button label="Cancel" disabled={note.isPending} onPress={close} />
    </Sheet>
  );
}

function AssignSheet({ data, userId, onClose }: { data: IncidentDetail; userId: string | undefined; onClose: () => void }) {
  const toast = useToast();
  const assign = useAssign(data.incident.id);
  // Fixed while the sheet is open, so that a second tap on a row never picks someone else.
  const [people] = useState(() => data.people.filter((person) => person.id !== data.incident.assigneeUserId).sort((a, b) => Number(b.id === userId) - Number(a.id === userId)));
  return (
    <Sheet title="Who handles it?" text={people.some((person) => person.id !== userId) ? "They are alerted now." : undefined} onClose={onClose}>
      {people.length ? (
        <List>
          {people.map((person, index) => (
            <Row
              key={person.id}
              first={index === 0}
              title={person.id === userId ? "Me" : person.name}
              disabled={assign.isPending}
              onPress={() =>
                assign.mutate(person.id, {
                  onSuccess: () => {
                    toast.done(person.id === userId ? "You are handling it" : `Handed over to ${person.name}`);
                    onClose();
                  },
                  onError: toast.failed,
                })
              }
            />
          ))}
        </List>
      ) : (
        <Txt color="mutedText">Nobody else in this project can handle incidents.</Txt>
      )}
      <Button label="Cancel" onPress={onClose} />
    </Sheet>
  );
}

function ResolveSheet({ data, down, onClose }: { data: IncidentDetail; down: boolean; onClose: () => void }) {
  const toast = useToast();
  const { can } = useProject();
  // The outage this form was opened for: the screen behind it may move on to a newer one.
  const [opening] = useState(data.incident.openingAt);
  const resolve = useResolve(data.incident.id, opening);
  const [summary, setSummary] = useState("");
  const [publish, setPublish] = useState(false);
  const monitor = data.trigger.monitor;
  const linked = data.statusPageIncidents.length > 0 && can.postStatus;
  const send = async () => {
    if (!(await confirmIdentity("Resolve this incident"))) return;
    resolve.mutate(
      { summary, publish },
      {
        onSuccess: ({ warning, alreadyResolved }) => {
          if (warning) toast.warn(`Resolved. ${warning}`);
          else if (alreadyResolved && publish) toast.warn("This was already resolved. Check your status page.");
          else toast.done("Incident resolved");
          onClose();
        },
        onError: (error) => {
          toast.failed(error);
          // It opened again: this form can no longer be sent.
          if (error instanceof ApiError && error.status === 409) onClose();
        },
      },
    );
  };
  return (
    <Sheet title="Resolve this incident?" text={!monitor ? undefined : down ? `${monitor.name} is still failing. If it fails again after a recovery, a new alert goes out.` : monitor.status === "up" ? `${monitor.name} passes again.` : undefined} onClose={onClose}>
      <Field label="What fixed it (optional)" value={summary} onChangeText={setSummary} placeholder="For the post-mortem" multiline maxLength={2000} />
      {linked ? (
        <List>
          <SwitchRow
            first
            title="Also tell customers it is resolved"
            detail={`Posts ${summary.trim() ? "the text above" : `“${RESOLVED_TEXT}”`} on your status page${data.statusPageIncidents.some((item) => item.deliverNotifications) ? " and emails subscribers" : ""}`}
            value={publish}
            onChange={setPublish}
          />
        </List>
      ) : null}
      <Button primary label="Resolve incident" busy={resolve.isPending} onPress={() => void send()} />
      <Button label="Cancel" onPress={onClose} />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  badges: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, marginVertical: 12 },
  runbooks: { gap: 10, marginTop: 14 },
  evidence: { gap: 12 },
  message: { borderRadius: 14, padding: 14, gap: 4 },
});
