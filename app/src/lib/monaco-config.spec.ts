import fs from "node:fs";
import path from "node:path";

const config = jest.fn();
jest.mock("@monaco-editor/react", () => ({ loader: { config } }));

it("loads the editor from the app, from a folder the build fills", () => {
  jest.isolateModules(() => { require("./monaco-config"); });
  expect(config).toHaveBeenCalledWith({ paths: { vs: `${window.location.origin}/monaco/vs` } });
  expect(fs.existsSync(path.join(path.dirname(require.resolve("monaco-editor/package.json")), "min/vs/loader.js"))).toBe(true);
});
