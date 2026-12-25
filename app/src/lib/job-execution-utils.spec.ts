/** @jest-environment node */
const rows: Record<string, unknown[]> = {};
jest.mock("@/utils/db", () => ({
  db: {
    select: (columns: object) => {
      const found = () => ("orderPosition" in columns ? rows.links : rows.tests);
      return { from: () => ({ where: () => Object.assign(Promise.resolve(found()), { orderBy: async () => found() }) }) };
    },
  },
}));
jest.mock("./variable-resolver", () => ({
  ...jest.requireActual("./variable-resolver"),
  resolveProjectVariables: jest.fn(),
}));
import { applyVariablesToTestScripts, prepareJobTestScripts } from "./job-execution-utils";
import { VariableResolutionError } from "./variable-resolution-error";
import { buildExecutionQueueErrorResponse, getSafeExecutionQueueErrorDetails } from "./execution-api-responses";
import { resolveProjectVariables } from "./variable-resolver";

const scripts = [{ id: "t1", name: "t", script: "getSecret('USED_KEY')" }];
const resolved = (errors?: string[]) =>
  jest.mocked(resolveProjectVariables).mockResolvedValue({ variables: {}, secrets: {}, files: {}, errors });

describe("applyVariablesToTestScripts", () => {
  beforeEach(() => jest.spyOn(console, "warn").mockImplementation(() => undefined));

  it("fails with a safe message when a used variable cannot be resolved", async () => {
    resolved(["Failed to resolve variable 'USED_KEY': secret internals"]);
    await expect(applyVariablesToTestScripts(scripts, "p", "[x]")).rejects.toThrow(
      "Project variables could not be resolved: USED_KEY",
    );
    await expect(applyVariablesToTestScripts(scripts, "p", "[x]")).rejects.not.toThrow(/internals/);
  });

  it("fails on project-wide resolution errors", async () => {
    resolved(["Failed to resolve variables: db down"]);
    await expect(applyVariablesToTestScripts(scripts, "p", "[x]")).rejects.toThrow(
      "Project variables could not be resolved",
    );
  });

  it("ignores a commented-out helper call and surfaces the key names as a typed error", async () => {
    resolved(["Failed to resolve variable 'OLD': bad"]);
    const commented = [{ id: "t", name: "t", script: "// getSecret('OLD')\n/* getSecret('OLD') */ const u = 'http://x'; getSecret('USED_KEY')" }];
    await expect(applyVariablesToTestScripts(commented, "p", "[x]")).resolves.toBeDefined();
    resolved(["Failed to resolve variable 'USED_KEY': bad"]);
    const error = await applyVariablesToTestScripts(commented, "p", "[x]").catch((e) => e);
    expect(error).toBeInstanceOf(VariableResolutionError);
    expect(buildExecutionQueueErrorResponse(error)?.status).toBe(422);
    expect(getSafeExecutionQueueErrorDetails(error)).toContain("USED_KEY");
  });

  it("ignores errors for variables no script references", async () => {
    resolved(["Failed to resolve variable 'OTHER_KEY': bad"]);
    await expect(applyVariablesToTestScripts(scripts, "p", "[x]")).resolves.toBeDefined();
  });
});

describe("prepareJobTestScripts", () => {
  beforeEach(() => {
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    resolved();
    rows.links = [{ testId: "t1", orderPosition: 0 }, { testId: "t2", orderPosition: 1 }];
  });

  it("keeps a test without a script, so the worker can report that it did not run", async () => {
    rows.tests = [
      { id: "t1", title: "Login", script: "test('x', () => {})", type: "browser" },
      { id: "t2", title: "Empty", script: "", type: "browser" },
    ];
    const { testScripts } = await prepareJobTestScripts("job", "project", "run");
    expect(testScripts.map(({ id, script }) => [id, script.trim()])).toEqual([["t1", "test('x', () => {})"], ["t2", ""]]);
  });

  it("refuses a job in which no test has a script", async () => {
    rows.tests = [{ id: "t1", title: "Login", script: "", type: "browser" }, { id: "t2", title: "Empty", script: "", type: "browser" }];
    await expect(prepareJobTestScripts("job", "project", "run")).rejects.toThrow("No valid test scripts found");
  });
});
