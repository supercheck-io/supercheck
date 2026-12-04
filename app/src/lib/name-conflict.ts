import { and, eq, ne, sql } from "drizzle-orm";
import { db } from "@/utils/db";
import { liveJob } from "@/lib/deletion/visibility";
import { jobs, tests } from "@/db/schema";
import { nameConflictMessage } from "@/lib/name-conflict-error";

/**
 * Returns a message when another test or job in the project already uses this name
 * (compared trimmed and case-insensitively), otherwise null. On an update, pass the
 * item itself: keeping its current name is always allowed, so legacy duplicates stay editable.
 * This check gives the friendly message early; the unique indexes (`tests_project_lower_title_idx`,
 * `jobs_project_lower_name_idx`) are the atomic guarantee, and writes map their violation through
 * `isNameConflictViolation` (`name-conflict-error.ts`) to the same message.
 */
export async function duplicateNameError(
  kind: "test" | "job",
  projectId: string,
  name: string,
  existing?: { id: string; name: string },
): Promise<string | null> {
  // NFC so "Café" typed as é or as e + U+0301 is one name. Trim only the characters the index's btrim removes
  // (JS trim() also strips U+00A0 etc., which the index keeps, so "Nightly\u00a0" and "Nightly" would slip past).
  // A loop, not a regex: an anchored `[ \t\r\n]+$` backtracks quadratically on long whitespace runs.
  const normalize = (value: string) => {
    const space = (c: string) => c === " " || c === "\t" || c === "\r" || c === "\n";
    let start = 0;
    let end = value.length;
    while (start < end && space(value[start])) start++;
    while (end > start && space(value[end - 1])) end--;
    return value.slice(start, end).normalize("NFC").toLowerCase();
  };
  if (existing && normalize(existing.name) === normalize(name)) return null;
  const table = kind === "test" ? tests : jobs;
  const column = kind === "test" ? tests.title : jobs.name;
  const [match] = await db
    .select({ id: table.id })
    .from(table)
    .where(
      and(
        eq(table.projectId, projectId),
        // Same normalization as `normalize`: tabs and newlines count as surrounding space too.
        sql`lower(normalize(btrim(${column}, E' \\t\\r\\n'), NFC)) = ${normalize(name)}`,
        existing ? ne(table.id, existing.id) : undefined,
        // A job being deleted keeps its row until the purge, but its name is free again.
        kind === "job" ? liveJob() : undefined,
      ),
    )
    .limit(1);
  if (!match) return null;
  return nameConflictMessage(kind, name);
}
