import { render } from "@testing-library/react";

const mockEditorProps: Array<Record<string, unknown>> = [];
jest.mock("@monaco-editor/react", () => ({
  Editor: (props: Record<string, unknown>) => {
    mockEditorProps.push(props);
    return null;
  },
  useMonaco: () => null,
}));
jest.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: "light" }) }));
jest.mock("./use-monaco-performance", () => ({ useMonacoPerformance: () => undefined }));
jest.mock("@/components/monaco-prefetcher", () => ({ getCachedTypeDefs: () => null }));
jest.mock("@/lib/monaco-config", () => ({ registerMonacoThemes: jest.fn(), getMonacoTheme: () => "vs" }));

import { MonacoEditorClient } from "./monaco-editor";

// An inmemory:// model never resolves imports against the types registered under file:///node_modules.
it("gives each editor its own file:/// model so @playwright/test imports resolve", () => {
  render(<><MonacoEditorClient value="" onChange={() => {}} /><MonacoEditorClient value="" onChange={() => {}} /></>);
  const paths = mockEditorProps.map((p) => p.path as string);
  expect(paths.length).toBeGreaterThanOrEqual(2);
  for (const path of paths) expect(path).toMatch(/^file:\/\/\/playground\/editor-\w+\.ts$/);
  expect(new Set(paths).size).toBe(2);
});
