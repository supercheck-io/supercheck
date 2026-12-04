import { isNameConflictViolation, NameConflictError, rethrowNameConflict } from "./name-conflict-error";

describe("unique-index violations", () => {
  const pg = (constraint_name: string) => ({ code: "23505", constraint_name });
  it("recognises both name indexes, raw or wrapped in a Drizzle cause", () => {
    expect(isNameConflictViolation(pg("tests_project_lower_title_idx"))).toBe(true);
    expect(isNameConflictViolation(Object.assign(new Error("x"), { cause: pg("jobs_project_lower_name_idx") }))).toBe(true);
  });
  it("ignores other unique violations and other errors", () => {
    expect(isNameConflictViolation(pg("tags_project_lower_name_idx"))).toBe(false);
    expect(isNameConflictViolation({ code: "40001", constraint_name: "tests_project_lower_title_idx" })).toBe(false);
    expect(isNameConflictViolation(null)).toBe(false);
  });
  it("rethrowNameConflict maps a violation to the friendly message and rethrows anything else", () => {
    expect(() => rethrowNameConflict("job", " Nightly ")(pg("jobs_project_lower_name_idx"))).toThrow(
      new NameConflictError('A job named "Nightly" already exists in this project. Choose a different name.'),
    );
    const other = new Error("boom");
    expect(() => rethrowNameConflict("job", "x")(other)).toThrow(other);
  });
});
