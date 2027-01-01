import { fireEvent, render, screen } from "@testing-library/react";

jest.mock("@monaco-editor/react", () => ({ Editor: () => <textarea aria-label="Editor content" />, useMonaco: () => null }));
jest.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: "light" }) }));
jest.mock("./use-monaco-performance", () => ({ useMonacoPerformance: () => undefined }));
jest.mock("@/components/monaco-prefetcher", () => ({ getCachedTypeDefs: () => null }));
jest.mock("@/lib/monaco-config", () => ({ registerMonacoThemes: jest.fn(), getMonacoTheme: () => "vs" }));

import { MonacoEditorClient } from "./monaco-editor";

it("tells how to leave the editor with the keyboard, not that Tab navigates", () => {
  render(<MonacoEditorClient value="" onChange={() => {}} />);
  const help = document.getElementById("editor-help")!.textContent!;
  expect(help).not.toMatch(/Use Tab to\s+navigate/);
  expect(help).toMatch(/Ctrl\+(Shift\+)?M/);
});

it("moves focus into the fullscreen editor and gives it back on Escape", () => {
  render(<MonacoEditorClient value="" onChange={() => {}} />);
  const opener = screen.getByRole("button", { name: "Open editor in fullscreen mode" });
  opener.focus();
  fireEvent.click(opener);
  const dialog = screen.getByRole("dialog", { name: "Editor" });
  const inside = dialog.contains(document.activeElement);
  dialog.querySelector("textarea")!.focus();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect({ inside, returned: document.activeElement === opener }).toEqual({ inside: true, returned: true });
});
