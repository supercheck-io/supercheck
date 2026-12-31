import { hasUnboundHelperCall } from "./helper-call-analysis";

describe("hasUnboundHelperCall globalThis", () => {
  it("detects globalThis.getFile(...)", () => {
    expect(hasUnboundHelperCall("globalThis.getFile('a')", "getFile")).toBe(true);
  });
  it("ignores a locally bound globalThis", () => {
    expect(
      hasUnboundHelperCall("const globalThis = { getFile() {} }; globalThis.getFile('a');", "getFile"),
    ).toBe(false);
  });
});

describe("hasUnboundHelperCall for a helper passed on instead of called", () => {
  it.each([
    ["keys.map(readFile);", true],
    ["const keys: string[] = []; keys.map(readFile);", true],
    ["const readFile = (path) => path; keys.map(readFile);", false],
    ["fs.readFile;", false],
    ["keys.map(globalThis.readFile);", true],
    ["const keys: string[] = []; keys.map(globalThis.readFile);", true],
    ["const load = (): typeof readFile => readFile;", true],
    ["console.log(typeof readFile, typeof globalThis.readFile);", false],
  ])("%s is %s", (script, expected) => {
    expect(hasUnboundHelperCall(script, "readFile")).toBe(expected);
  });
});

describe("hasUnboundHelperCall in a script that does not parse", () => {
  it.each([
    ["imports that are never closed", "import { a ".repeat(20_000)],
    ["one long import without a module", `import { ${"getFile ".repeat(20_000)}}`],
  ])("stays fast on %s", (_name, script) => {
    const start = performance.now();
    hasUnboundHelperCall(script, "getFile");
    expect(performance.now() - start).toBeLessThan(1_000);
  });
  it("ignores a call to an imported function", () => {
    const script = "import {\n  a,\n  getFile as getFile\n} from 'x';\nconst n: string = getFile('k');";
    expect(hasUnboundHelperCall(script, "getFile")).toBe(false);
  });
});
