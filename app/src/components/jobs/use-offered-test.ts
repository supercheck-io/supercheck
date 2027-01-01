import { useSearchParams } from "next/navigation";

import type { Test } from "./schema";
import { useTestTags } from "@/hooks/use-tags";
import { useTest } from "@/hooks/use-tests";
import { isUuid } from "@/lib/uuid";

export type OfferedTest = { id: string | null; loading: boolean; test: Test | null; problem: string | null; missing?: boolean };

/** The test that `?test=<id>` puts into a new job. Only a test of the current project that this kind of job can run. */
export function useOfferedTest(performance: boolean, projectId: string | undefined): OfferedTest {
  const id = useSearchParams()?.get("test") || null;
  const readable = projectId && isUuid(id) ? id : null;
  // Fresh: the cached copy is not kept per project.
  const { data, error, isLoading } = useTest(readable, { fresh: true });
  const tags = useTestTags(readable);

  const none = { id, loading: false, test: null, problem: null };
  if (!projectId) return { ...none, loading: true };
  if (!id) return none;
  if (readable && (isLoading || (!error && tags.isLoading))) return { ...none, loading: true };
  if (error && (error as { status?: number }).status !== 404) return { ...none, problem: "Could not load the test. Reload the page to try again, or select a test below." };
  if (error || !data) return { ...none, missing: true, problem: "That test is not in this project. Select a test below." };
  if ((data.type === "performance") !== performance) {
    return { ...none, problem: performance ? "That is not a performance test, so this job cannot run it. Select a test below." : "That is a performance test, which needs a performance job. Select another test below." };
  }
  return {
    ...none,
    test: { id: data.id, name: data.title || data.name, description: data.description ?? null, type: data.type as Test["type"], tags: tags.testTags },
  };
}

/** Title and daily schedule for a job made from one test. */
export function jobForTest(test: Test) {
  const ending = ", daily";
  return { name: `${test.name.slice(0, 255 - ending.length)}${ending}`, description: "", cronSchedule: "0 4 * * *" };
}
