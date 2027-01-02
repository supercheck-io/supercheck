import { useState } from "react";
import { StyleSheet, View } from "react-native";

import { RunRow } from "@/components/rows";
import { Screen } from "@/components/screen";
import { Button, Empty, Heading, List, Segments } from "@/components/ui";
import { useHome, useProject, useRuns, type RunFilter } from "@/lib/queries";
import { useNow } from "@/lib/use-now";

const FILTERS = [["all", "All"], ["failed", "Failed"], ["error", "Error"], ["running", "Running"], ["passed", "Passed"]] as const;

export default function RunsScreen() {
  useNow();
  const [filter, setFilter] = useState<RunFilter>("all");
  const runs = useRuns(filter);
  const home = useHome();
  const { me, project } = useProject();
  const attention = filter === "all" ? (home.data?.failedJobs ?? []) : [];
  const listed = new Set(attention.map((job) => job.runId));
  // A run that starts while pages are read can move a row onto two of them.
  const all = new Map(runs.data?.pages.flatMap((page) => page.data).map((run) => [run.id, run]));
  const rest = [...all.values()].filter((run) => !listed.has(run.id));
  // Without a project the runs are never asked for.
  if (!project) {
    return (
      <Screen query={me}>
        <Empty title="No project yet" text="Create a project on the web, or ask a colleague to invite you." />
      </Screen>
    );
  }
  return (
    <Screen
      query={runs}
      refresh={() => home.refetch()}
      controls={
        <View style={styles.filters}>
          <Segments label="Status" options={FILTERS} value={filter} onChange={setFilter} />
        </View>
      }
    >
      {attention.length ? (
        <>
          <Heading first>Failed jobs</Heading>
          <List>{attention.map((job, index) => <RunRow key={job.runId} id={job.runId} name={job.jobName} status={job.status} at={job.at} first={index === 0} />)}</List>
          {rest.length ? <Heading>Recent</Heading> : null}
        </>
      ) : null}
      {rest.length ? (
        <List>
          {rest.map((run, index) => (
            <RunRow key={run.id} id={run.id} name={run.jobName} status={run.cancelled ? "cancelled" : run.status} at={run.status === "running" ? run.startedAt : (run.completedAt ?? run.startedAt)} durationMs={run.durationMs} first={index === 0} />
          ))}
        </List>
      ) : attention.length ? null : (
        <Empty title={filter === "all" ? "No runs yet" : "No runs with this status"} text={filter === "all" ? "Runs of your jobs appear here." : undefined} />
      )}
      {runs.hasNextPage ? <Button label="Show more" busy={runs.isFetchingNextPage} onPress={() => void runs.fetchNextPage()} style={styles.more} /> : null}
    </Screen>
  );
}

const styles = StyleSheet.create({ filters: { marginTop: 12, marginBottom: 16 }, more: { marginTop: 14 } });
