/** Mapping of the test/job name unique-index violation to the friendly duplicate-name error. No database imports, so route specs can mock `name-conflict` alone. */
export const nameConflictMessage = (kind: "test" | "job", name: string) =>
  `A ${kind} named "${name.trim()}" already exists in this project. Choose a different name.`;

const NAME_UNIQUE_INDEXES = new Set(["tests_project_lower_title_idx", "jobs_project_lower_name_idx"]);

/** A concurrent save won the race for the name: unique violation 23505 on one of the name indexes. Drizzle wraps the driver error in `cause`. */
export const isNameConflictViolation = (e: unknown) =>
  [e, (e as { cause?: unknown } | null)?.cause].some((x) => {
    const pg = x as { code?: string; constraint_name?: string } | null | undefined;
    return pg?.code === "23505" && NAME_UNIQUE_INDEXES.has(pg.constraint_name ?? "");
  });

export class NameConflictError extends Error {}

/** `.catch()` handler for a test or job write: turns the unique-index violation into a `NameConflictError` carrying the friendly message. */
export const rethrowNameConflict = (kind: "test" | "job", name: string) => (e: unknown): never => {
  throw isNameConflictViolation(e) ? new NameConflictError(nameConflictMessage(kind, name)) : e;
};
