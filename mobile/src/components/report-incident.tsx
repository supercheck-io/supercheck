import * as Crypto from "expo-crypto";
import { useRouter } from "expo-router";
import { useState } from "react";
import { ActivityIndicator, View } from "react-native";

import { Check, Siren } from "@/components/icons";
import { Field, Sheet } from "@/components/sheet";
import { useToast } from "@/components/toast";
import { Button, List, Row, Segments, Txt } from "@/components/ui";
import { ApiError, errorText } from "@/lib/api";
import { severity as severityName } from "@/lib/format";
import { openProject, useProject, useReportIncident, useServices, useWhoIsPaged } from "@/lib/queries";
import { useColors } from "@/lib/theme";
import type { Severity, WhoIsPaged } from "@/lib/types";

const SEVERITIES = [["sev1", "Critical"], ["sev2", "High"], ["sev3", "Medium"], ["sev4", "Low"]] as const;
/** More choices than this get a search field. */
const SEARCH_FROM = 10;

type Named = { id: string; name: string };
/** `id` is made once per report and sent with every try, so the server opens one incident however often it arrives. */
type Draft = { id: string; title: string; severity: Severity; projectId: string; service: Named | null; note: string };

export function pagingText(who: WhoIsPaged, severity: Severity) {
  if (who.paged) return `Pages first: ${who.person ? `${who.person}, on call for ${who.target}` : who.target}.`;
  if (who.reason === "severity_not_paged") return `Nobody is paged for ${severityName(severity).toLowerCase()} incidents in this project.`;
  if (who.reason === "nobody_reachable") return `No step of ${who.policy.name} reaches anyone, so the project admins are told instead.`;
  if (who.reason === "not_in_plan") return "Nobody is paged. On-call is not in your plan.";
  return "Nobody is paged. No escalation policy covers this.";
}

function Choices({ options, selected, onPick }: { options: { id: string; name: string; detail?: string }[]; selected: string; onPick: (id: string) => void }) {
  const colors = useColors();
  const [search, setSearch] = useState("");
  const found = options.filter(({ name }) => name.toLowerCase().includes(search.trim().toLowerCase()));
  return (
    <>
      {options.length > SEARCH_FROM ? <Field label="Search" value={search} onChangeText={setSearch} autoCorrect={false} /> : null}
      {found.length ? (
        <List>
          {found.map(({ id, name, detail }, index) => (
            <Row key={id} first={index === 0} title={name} detail={detail} selected={id === selected} right={id === selected ? <Check size={20} color={colors.text} /> : null} onPress={() => onPick(id)} />
          ))}
        </List>
      ) : <Txt color="mutedText">Nothing found.</Txt>}
    </>
  );
}

/** The button and its form. A tap outside keeps what was typed; Cancel throws it away. */
export function ReportIncident() {
  const colors = useColors();
  const router = useRouter();
  const toast = useToast();
  const { me, projectId } = useProject();
  const allowed = me.data?.projects.filter((project) => project.can.createIncidents) ?? [];
  const [draft, setDraft] = useState<Draft | null>(null);
  const [open, setOpen] = useState(false);
  const [picking, setPicking] = useState<"project" | "service" | null>(null);
  const report = useReportIncident();
  const asked = open ? draft : null;
  const services = useServices(asked?.projectId);
  const who = useWhoIsPaged(asked?.projectId, asked?.severity ?? "sev3", asked?.service?.id);
  if (!allowed.length) return null;

  const start = () => {
    setDraft((kept) => kept ?? { id: Crypto.randomUUID(), title: "", severity: "sev3", projectId: allowed.find((project) => project.id === projectId)?.id ?? "", service: null, note: "" });
    setOpen(true);
  };
  const discard = () => {
    setOpen(false);
    setDraft(null);
    setPicking(null);
    report.reset();
  };
  const { error } = report;
  // Without a clear answer the report may have arrived all the same.
  const unclear = error !== null && !(error instanceof ApiError && error.status < 500);
  // The form must keep showing what was sent: a change made now would be lost if the first try did arrive.
  const locked = report.isPending || unclear;
  const change = (part: Partial<Draft>) => {
    if (locked) return;
    setDraft((kept) => kept && { ...kept, ...part });
    setPicking(null);
  };
  const send = ({ id, title, severity, projectId: target, service, note }: Draft) =>
    report.mutate(
      { projectId: target, requestId: id, title: title.trim(), severity, primaryServiceId: service?.id ?? null, summary: note.trim() || null },
      {
        onSuccess: ({ incident, existing }) => {
          discard();
          toast.done(existing ? `Already reported as #${incident.incidentNumber}` : `Incident #${incident.incidentNumber} opened`);
          openProject(target);
          router.push({ pathname: "/incident/[id]", params: { id: incident.id } });
        },
      },
    );

  const button = <Button label="Report incident" icon={Siren} onPress={start} />;
  if (!open || !draft) return button;
  const project = allowed.find(({ id }) => id === draft.projectId);

  const back = () => setPicking(null);
  const severalOrganizations = new Set(allowed.map(({ organizationName }) => organizationName)).size > 1;
  // One sheet for the form and its lists: iOS can fail to show a second one while the first is closing.
  return (
    <>
      {button}
      {/* Open while it sends: the answer decides what comes next. */}
      <Sheet
        title={picking === "project" ? "Project" : picking === "service" ? "Service" : "Report an incident"}
        text={picking ? undefined : "For a problem no alert caught."}
        onClose={() => (picking ? back() : !report.isPending && setOpen(false))}
      >
        {picking ? (
          <>
            {picking === "project" ? (
              <Choices
                options={allowed.map(({ id, name, organizationName }) => ({ id, name, detail: organizationName }))}
                selected={draft.projectId}
                onPick={(id) => change(id === draft.projectId ? {} : { projectId: id, service: null })}
              />
            ) : services.data ? (
              <Choices options={[{ id: "", name: "No service" }, ...services.data]} selected={draft.service?.id ?? ""} onPick={(id) => change({ service: services.data.find((service) => service.id === id) ?? null })} />
            ) : services.isError ? (
              <>
                <Txt color="mutedText">The services could not be loaded. You can report without one.</Txt>
                <Button label="Load again" onPress={() => void services.refetch()} />
              </>
            ) : <ActivityIndicator accessibilityLabel="Loading services" color={colors.mutedText} />}
            <Button label="Back" onPress={back} />
          </>
        ) : (
          <>
            <Field label="Title" value={draft.title} onChangeText={(title) => change({ title })} maxLength={500} placeholder="Checkout API failures" editable={!locked} />
            <View style={{ gap: 6 }}>
              <Txt kind="small" color="mutedText">{severityName(draft.severity)}</Txt>
              <Segments label="Severity" options={SEVERITIES} value={draft.severity} onChange={(severity) => change({ severity })} />
            </View>
            <List>
              <Row first title="Project" detail={project ? (severalOrganizations ? `${project.name}, ${project.organizationName}` : project.name) : "Choose a project"} disabled={locked} onPress={allowed.length > 1 || !project ? () => setPicking("project") : undefined} />
              <Row title="Service (optional)" detail={draft.service?.name ?? "None"} disabled={locked || !project} onPress={() => setPicking("service")} />
            </List>
            <Field label="Note (optional)" value={draft.note} onChangeText={(note) => change({ note })} multiline maxLength={4000} editable={!locked} />
            <Txt accessibilityLiveRegion="polite">
              {!project ? "Choose a project to see who is paged." : who.isError ? "Could not check who is paged. You can still send the report." : who.data ? pagingText(who.data.who, draft.severity) : "Checking who is paged"}
            </Txt>
            {error ? (
              <Txt color="failureText" accessibilityRole="alert" accessibilityLiveRegion="assertive">
                {errorText(error)}{unclear ? " What you wrote is kept. If the report did arrive, trying again does not open a second incident. You can change it once it is sent." : ""}
              </Txt>
            ) : null}
            <Button primary label={error ? "Try again" : "Report incident"} busy={report.isPending} disabled={!draft.title.trim() || !project} onPress={() => send(draft)} />
            <Button label="Cancel" disabled={report.isPending} onPress={discard} />
          </>
        )}
      </Sheet>
    </>
  );
}
