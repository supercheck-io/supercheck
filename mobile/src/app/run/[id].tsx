import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { StyleSheet, View } from "react-native";

import { ExternalLink, RotateCcw, Square } from "@/components/icons";
import { Picture } from "@/components/picture";
import { Screen } from "@/components/screen";
import { Sheet } from "@/components/sheet";
import { TestList } from "@/components/test-list";
import { useToast } from "@/components/toast";
import { Badge, Button, ErrorText, Facts, Heading, Txt } from "@/components/ui";
import { unclear } from "@/lib/api";
import { duration, milliseconds, moment, plural, since } from "@/lib/format";
import { RUN_STATUS, TRIGGER } from "@/lib/labels";
import { useKeptItem } from "@/lib/open-item";
import { isRunning, runJobKey, useCancelRun, useProject, useRun, useRunJob, useUnclearTry } from "@/lib/queries";
import { useColors } from "@/lib/theme";
import { openWebPage } from "@/lib/web-page";
import { useNow } from "@/lib/use-now";

export default function RunScreen() {
  useNow();
  const { id } = useLocalSearchParams<{ id: string }>();
  useKeptItem("run", id);
  const colors = useColors();
  const router = useRouter();
  const toast = useToast();
  const { can } = useProject();
  const query = useRun(id);
  const cancel = useCancelRun(id);
  const [asking, setAsking] = useState(false);
  const run = query.data;
  const start = useRunJob(run?.job?.id);
  // A second tap would run it twice. Reading the run again shows the new one, if there is one.
  const lastTry = useUnclearTry(runJobKey(run?.job?.id), query);
  const live = isRunning(run?.status);
  const status = run && (RUN_STATUS[run.status] ?? { label: run.status, tone: "neutral" as const });
  const { passed, failed, total } = run?.tests ?? {};

  // The report lists every test with its error. Without one, the run's own reason, errors and counts stand in.
  const report = run?.report?.tests.length ? run.report : null;
  const failures = report ? [] : (run?.failures ?? []);
  const reason = report?.counts.failed ? null : run?.reason;
  const reportPath = run?.reportPath;

  const runAgain = () =>
    run?.job &&
    start.mutate(run.job, {
      onSuccess: ({ runId }) => {
        toast.done("Job started");
        if (runId) router.replace({ pathname: "/run/[id]", params: { id: runId } });
      },
      onError: (error) => (unclear(error) ? toast.warn("We could not confirm that the job started.") : toast.failed(error)),
    });

  const footer = !run ? null : live && can.cancelRuns ? (
    <Button label="Cancel run" icon={Square} onPress={() => setAsking(true)} share />
  ) : run.latestRunId ? (
    <Button label="Open latest run" onPress={() => router.replace({ pathname: "/run/[id]", params: { id: run.latestRunId! } })} share />
  ) : !live && can.runJobs && run.job?.testIds.length ? (
    lastTry?.state === "checking" ? (
      <Button primary label="Checking" busy onPress={runAgain} share />
    ) : lastTry?.state === "unread" || lastTry?.state === "read" ? (
      <>
        <Txt kind="small" color="warningText" accessibilityLiveRegion="polite" style={styles.unclear}>{`We could not confirm that the job started. ${lastTry.state === "read" ? "No new run shows so far." : "It may be running already."}`}</Txt>
        <Button label="Run again anyway" icon={RotateCcw} onPress={runAgain} share />
      </>
    ) : <Button primary label="Run job again" icon={RotateCcw} busy={lastTry?.state === "sending"} onPress={runAgain} share />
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

          {reason || failures.length ? (
            <>
              <Heading>Why it failed</Heading>
              {failures.length === 0 ? <Txt>{reason}</Txt> : null}
              {failures.map((failure, index) => (
                <View key={index} style={styles.failure}>
                  <View style={[styles.reason, { backgroundColor: colors.card }]}>
                    <Txt kind="strong">{failure.title}</Txt>
                    {failure.message ? <ErrorText text={failure.message} muted /> : null}
                  </View>
                  {failure.screenshotUrl ? <Picture path={failure.screenshotUrl} caption="Screenshot at the moment it failed" /> : null}
                </View>
              ))}
            </>
          ) : null}

          {report ? (
            <View style={styles.tests}>
              <Heading first>Tests</Heading>
              <TestList key={run.id} report={report} />
            </View>
          ) : null}
          {!report && passed != null && failed != null && total ? (
            <>
              <Heading>Tests</Heading>
              <View accessible accessibilityRole="image" accessibilityLabel={`${passed} of ${plural(total, "test")} passed`} style={[styles.progress, { backgroundColor: failed ? colors.failure : colors.muted }]}>
                <View style={{ width: `${(passed / total) * 100}%`, backgroundColor: colors.success }} />
              </View>
              <Txt kind="small" color="mutedText">{[`${passed} passed`, failed ? `${failed} failed` : "", total - passed - failed > 0 ? `${total - passed - failed} did not run` : ""].filter(Boolean).join(", ")}</Txt>
            </>
          ) : null}

          {reportPath ? <Button label="Open full report" icon={ExternalLink} onPress={() => void openWebPage(reportPath).catch(() => toast.failed(new Error("Could not open the report")))} style={styles.report} /> : null}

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
  badges: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10, marginVertical: 12 },
  tests: { gap: 12, marginTop: 22 },
  report: { marginTop: 14 },
  unclear: { width: "100%" },
  failure: { gap: 12, marginBottom: 16 },
  reason: { borderRadius: 14, padding: 14, gap: 4 },
  progress: { flexDirection: "row", height: 8, borderRadius: 4, overflow: "hidden", marginBottom: 8 },
});
