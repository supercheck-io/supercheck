import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { StyleSheet, View } from "react-native";

import { RotateCcw, Square } from "@/components/icons";
import { Picture } from "@/components/picture";
import { Screen } from "@/components/screen";
import { Sheet } from "@/components/sheet";
import { useToast } from "@/components/toast";
import { Badge, Button, Facts, Heading, Txt } from "@/components/ui";
import { duration, milliseconds, moment, plural, since } from "@/lib/format";
import { RUN_STATUS, TRIGGER } from "@/lib/labels";
import { isRunning, useCancelRun, useProject, useRun, useRunJob } from "@/lib/queries";
import { useColors } from "@/lib/theme";

export default function RunScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const colors = useColors();
  const router = useRouter();
  const toast = useToast();
  const { can } = useProject();
  const query = useRun(id);
  const start = useRunJob();
  const cancel = useCancelRun(id);
  const [asking, setAsking] = useState(false);
  const run = query.data;
  const live = isRunning(run?.status);
  const status = run && (RUN_STATUS[run.status] ?? { label: run.status, tone: "neutral" as const });
  const { passed, failed, total } = run?.tests ?? {};

  const runAgain = () =>
    run?.job &&
    start.mutate(run.job, {
      onSuccess: ({ runId }) => {
        toast.done("Job started");
        if (runId) router.replace({ pathname: "/run/[id]", params: { id: runId } });
      },
      onError: toast.failed,
    });

  const footer = !run ? null : live && can.cancelRuns ? (
    <Button label="Cancel run" icon={Square} onPress={() => setAsking(true)} style={styles.fill} />
  ) : run.latestRunId ? (
    <Button label="Open latest run" onPress={() => router.replace({ pathname: "/run/[id]", params: { id: run.latestRunId! } })} style={styles.fill} />
  ) : !live && can.runJobs && run.job?.testIds.length ? (
    <Button primary label="Run job again" icon={RotateCcw} busy={start.isPending} onPress={runAgain} style={styles.fill} />
  ) : null;

  return (
    <Screen query={query} footer={footer}>
      {run && status ? (
        <>
          <Txt kind="title" accessibilityRole="header">{run.job?.name ?? "Deleted job"}</Txt>
          <View style={styles.badges}>
            <Badge {...status} />
            <Txt kind="small" color="mutedText">{live ? (run.startedAt ? `${since(run.startedAt)} so far` : "") : run.durationMs ? `Took ${duration(run.durationMs)}` : ""}</Txt>
          </View>
          <Txt color="mutedText">{run.trigger === "manual" && run.triggeredByName ? `Started by ${run.triggeredByName}` : TRIGGER[run.trigger]}</Txt>

          {run.reason || run.failures.length ? (
            <>
              <Heading>Why it failed</Heading>
              {run.failures.length === 0 ? <Txt>{run.reason}</Txt> : null}
              {run.failures.map((failure, index) => (
                <View key={index} style={styles.failure}>
                  <View style={[styles.reason, { backgroundColor: colors.card }]}>
                    <Txt kind="strong">{failure.title}</Txt>
                    {failure.message ? <Txt kind="small" color="mutedText" selectable>{failure.message}</Txt> : null}
                  </View>
                  {failure.screenshotUrl ? <Picture path={failure.screenshotUrl} caption="Screenshot at the moment it failed" /> : null}
                </View>
              ))}
            </>
          ) : null}

          {passed != null && failed != null && total ? (
            <>
              <Heading>Tests</Heading>
              <View accessible accessibilityRole="image" accessibilityLabel={`${passed} of ${plural(total, "test")} passed`} style={[styles.progress, { backgroundColor: failed ? colors.failure : colors.muted }]}>
                <View style={{ width: `${(passed / total) * 100}%`, backgroundColor: colors.success }} />
              </View>
              <Txt kind="small" color="mutedText">{[`${passed} passed`, failed ? `${failed} failed` : "", total - passed - failed > 0 ? `${total - passed - failed} did not run` : ""].filter(Boolean).join(", ")}</Txt>
            </>
          ) : null}

          <Facts
            rows={[
              ["95% faster than", run.performance?.p95Ms != null ? milliseconds(run.performance.p95Ms) : null],
              ["Requests", run.performance?.requests?.toLocaleString()],
              ["Failed requests", run.performance?.failedRequests?.toLocaleString()],
              ["Thresholds", run.performance?.thresholdsPassed == null ? null : run.performance.thresholdsPassed ? "All met" : "Not met"],
              ["Started", moment(run.startedAt)],
              ["Finished", moment(run.completedAt)],
            ]}
          />
        </>
      ) : null}
      {asking ? (
        <Sheet title="Cancel this run?" text="The remaining tests do not run. You can start the job again later." onClose={() => setAsking(false)}>
          <Button
            primary
            label="Cancel run"
            busy={cancel.isPending}
            onPress={() =>
              cancel.mutate(undefined, {
                onSuccess: () => toast.done("Run cancelled"),
                onError: toast.failed,
                onSettled: () => setAsking(false),
              })
            }
          />
          <Button label="Keep it running" onPress={() => setAsking(false)} />
        </Sheet>
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  badges: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10, marginVertical: 12 },
  failure: { gap: 12, marginBottom: 16 },
  reason: { borderRadius: 14, padding: 14, gap: 4 },
  progress: { flexDirection: "row", height: 8, borderRadius: 4, overflow: "hidden", marginBottom: 8 },
});
