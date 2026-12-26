import { useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { ActivityIndicator, StyleSheet, View } from "react-native";

import { Sparkles } from "@/components/icons";
import { useToast } from "@/components/toast";
import { Button, Txt } from "@/components/ui";
import { ApiError, ConnectionError } from "@/lib/api";
import { useInvestigate, useProject } from "@/lib/queries";
import { useColors } from "@/lib/theme";
import type { IncidentDetail } from "@/lib/types";

const DAILY_LIMIT = "Your organization has used today's AI allowance, which resets at 00:00 UTC.";
/** Said here, not by the server: its texts suggest to subscribe, which an app in the stores may not do. */
const REFUSED: Record<string, string> = {
  daily_ai_limit: DAILY_LIMIT,
  trial_limit: "Your trial's AI investigations are used up.",
  spending_limit: "Your organization has reached its spending cap.",
  subscription_required: "AI investigations are not in your organization's plan.",
};

function refusal(error: unknown) {
  if (!(error instanceof ApiError)) return null;
  return REFUSED[error.code ?? ""] ?? (error.status === 402 ? "AI investigations are not available to your organization right now." : null);
}

/** What Copilot found, whether it is looking now, and a way to start it. */
export function InvestigationCard({ query, data, canStart }: { query: Pick<UseQueryResult, "isError" | "isPaused">; data: IncidentDetail; canStart: boolean }) {
  const colors = useColors();
  const toast = useToast();
  const client = useQueryClient();
  const { projectId } = useProject();
  const start = useInvestigate(data.incident.id);
  const { incident, investigation } = data;
  const running = investigation?.status === "running";
  // An older server cannot say whether one is running, so nothing is offered there.
  const offer = canStart && investigation !== undefined && !running;
  const failed = investigation != null && !running && investigation.status !== "completed";
  // An investigation that ran out of steps can have found something, but only the timeline has it.
  const ended = investigation?.status !== "completed" ? null
    : investigation.partial ? "The last investigation stopped early. What it found is in the timeline."
    : incident.rootCause ? null : "The last investigation found no clear cause. The timeline shows what it looked at.";
  // It started, or its request may have arrived although the answer did not. Until the incident is read again, a second tap could start a second one.
  const unsure = (start.isSuccess || start.error instanceof ConnectionError) && (query.isError || query.isPaused);
  if (!incident.rootCause && !incident.suggestedFix && !offer && !running && !failed && !ended) return null;

  const investigate = () =>
    start.mutate(undefined, {
      onSuccess: () => toast.done("Investigation started"),
      onError: (error) => {
        // Someone else was faster, or only the answer was lost: the screen already shows the one that runs, or what it found.
        const now = client.getQueryState<IncidentDetail>(["project", projectId, "incident", incident.id]);
        const latest = now?.data?.investigation;
        if (latest && (latest.status === "running" || latest.id !== investigation?.id)) return;
        const lost = error instanceof ConnectionError && (now?.status === "error" || now?.fetchStatus === "paused");
        const text = lost ? "No connection. The investigation may have started." : refusal(error);
        if (text) toast.warn(text);
        else toast.failed(error);
      },
    });

  return (
    <View style={[styles.card, { borderColor: colors.border }]}>
      <View style={styles.head}>
        <Sparkles size={18} color={colors.ai} />
        <Txt kind="strong" style={styles.fill}>Copilot</Txt>
        {incident.confidence != null ? <Txt kind="badge" color="mutedText">{`${Math.round(incident.confidence * 100)}% confident`}</Txt> : null}
      </View>
      {incident.rootCause ? <Txt selectable>{incident.rootCause}</Txt> : null}
      {incident.suggestedFix ? <Txt selectable><Txt kind="strong">Suggested fix: </Txt>{incident.suggestedFix}</Txt> : null}
      {running ? (
        <View style={styles.head}>
          <ActivityIndicator size="small" color={colors.ai} />
          <Txt color="mutedText" style={styles.fill} accessibilityLiveRegion="polite">Investigating. This can take a few minutes.</Txt>
        </View>
      ) : null}
      {failed ? <Txt color="failureText" accessibilityLiveRegion="polite">{`The last investigation failed. ${investigation.errorCode === "daily_limit" ? DAILY_LIMIT : offer ? "You can try again." : ""}`.trim()}</Txt> : null}
      {ended ? <Txt color="mutedText" accessibilityLiveRegion="polite">{ended}</Txt> : null}
      {offer && !unsure && !investigation && !incident.rootCause ? <Txt color="mutedText">AI looks for the cause in what Supercheck recorded. It never changes your systems.</Txt> : null}
      {offer && unsure ? <Txt color="mutedText" accessibilityLiveRegion="polite">This shows whether the investigation started as soon as you are back online.</Txt> : null}
      {offer ? <Button label={investigation ? "Investigate again" : "Investigate"} icon={Sparkles} busy={start.isPending} disabled={unsure} onPress={investigate} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, minWidth: 0 },
  card: { borderWidth: 1, borderRadius: 14, padding: 15, gap: 10, marginTop: 18 },
  head: { flexDirection: "row", alignItems: "center", gap: 8 },
});
