import { and, eq, ne, sql } from "drizzle-orm";
import { db } from "@/utils/db";
import { liveJob } from "@/lib/deletion/visibility";
import { jobs, tests } from "@/db/schema";

/**
 * Returns a message when another test or job in the project already uses this name
 * (compared trimmed and case-insensitively), otherwise null. On an update, pass the
 * item itself: keeping its current name is always allowed, so legacy duplicates stay editable.
 * shortcut: app-level check, so two saves in the same instant can still both win;
 * add a unique index once existing duplicates are cleaned up.
 */
export async function duplicateNameError(
  kind: "test" | "job",
  projectId: string,
  name: string,
  existing?: { id: string; name: string },
): Promise<string | null> {
  // NFC so "Café" typed as é or as e + U+0301 is one name.
  const normalize = (value: string) => value.trim().normalize("NFC").toLowerCase();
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
  return `A ${kind} named "${name.trim()}" already exists in this project. Choose a different name.`;
}
