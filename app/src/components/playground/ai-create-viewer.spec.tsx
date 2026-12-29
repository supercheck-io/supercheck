/**
 * SC-97(b): "Illegal value for lineNumber" in the AI create dialog.
 *
 * The dialog used to write the Monaco model itself (model.setValue) while @monaco-editor/react also
 * applied the `value` prop with executeEdits. The second writer raced the library's edit, so Monaco
 * could lay out a shrinking model with a stale line number. The text must have one writer: the prop.
 */

type MockModel = {
  text: string;
  disposed: boolean;
  setValue: jest.Mock;
  getValue: () => string;
  getFullModelRange: () => { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number };
  isDisposed: () => boolean;
  dispose: () => void;
  applyFromLibrary: (text: string) => void;
};

const mockModels: MockModel[] = [];
let mockEditorOnChange: ((value: string | undefined) => void) | undefined;

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }));
jest.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: "dark" }) }));
jest.mock("@monaco-editor/react", () => ({
  loader: { config: jest.fn() },
  useMonaco: () => null,
  Editor: (props: { value: string; onChange?: (value: string | undefined) => void; onMount?: (editor: unknown) => void }) => {
    const { useEffect, useRef } = jest.requireActual("react") as typeof import("react");
    const { value, onChange, onMount } = props;
    const editorRef = useRef<{ getModel: () => MockModel; getValue: () => string; executeEdits: (source: string, edits: Array<{ range: unknown; text: string }>) => void } | null>(null);

    useEffect(() => {
      const model: MockModel = {
        text: "",
        disposed: false,
        setValue: jest.fn(),
        getValue: () => model.text,
        getFullModelRange: () => {
          // Monaco throws this when a range is built for a model that no longer has those lines.
          if (model.disposed) throw new Error("Model is disposed");
          return { startLineNumber: 1, startColumn: 1, endLineNumber: model.text.split("\n").length, endColumn: 1 };
        },
        isDisposed: () => model.disposed,
        dispose: () => { model.disposed = true; },
        applyFromLibrary: (text: string) => { model.text = text; },
      };
      mockModels.push(model);
      editorRef.current = {
        getModel: () => model,
        getValue: () => model.text,
        // Like the library: the range is computed from the model at the moment of the edit.
        executeEdits: (_source: string, edits: Array<{ text: string }>) => {
          for (const edit of edits) model.applyFromLibrary(edit.text);
        },
      };
      onMount?.(editorRef.current);
      // eslint-disable-next-line react-hooks/exhaustive-deps -- mount only, like the library
    }, []);

    useEffect(() => {
      mockEditorOnChange = onChange;
    });

    useEffect(() => {
      const editor = editorRef.current;
      if (!editor) return;
      if (value === editor.getValue()) return;
      editor.executeEdits("", [{ range: editor.getModel().getFullModelRange(), text: value }]);
    }, [value]);

    return <pre data-testid="editor-value">{value}</pre>;
  },
}));

import { act, fireEvent, render, screen } from "@testing-library/react";
import { AICreateViewer } from "./ai-create-viewer";

const props = {
  currentScript: "existing",
  explanation: "",
  isVisible: true,
  onAccept: jest.fn(),
  onReject: jest.fn(),
  onClose: jest.fn(),
};

beforeEach(() => {
  mockModels.length = 0;
  mockEditorOnChange = undefined;
  jest.clearAllMocks();
});

describe("AICreateViewer editor sync", () => {
  it("streams and finishes through the value prop without writing the model itself", () => {
    const { rerender } = render(<AICreateViewer {...props} generatedScript="" isStreaming streamingContent="const a = 1;" />);
    const model = mockModels[0];
    expect(model.text).toBe("const a = 1;");

    rerender(<AICreateViewer {...props} generatedScript="" isStreaming streamingContent={"const a = 1;\nconst b = 2;"} />);
    expect(model.text).toBe("const a = 1;\nconst b = 2;");

    rerender(<AICreateViewer {...props} generatedScript={"const a = 1;\nconst b = 2;"} />);
    expect(model.text).toBe("const a = 1;\nconst b = 2;");
    // One writer: the library applies the prop. A direct model.setValue here raced its edit.
    expect(model.setValue).not.toHaveBeenCalled();
  });

  it("shows and applies the generated script when streaming ends", () => {
    const { rerender } = render(<AICreateViewer {...props} generatedScript="" isStreaming streamingContent="partial" />);
    rerender(<AICreateViewer {...props} generatedScript="final script" />);

    expect(screen.getByTestId("editor-value")).toHaveTextContent("final script");
    expect(mockModels[0].text).toBe("final script");
    fireEvent.click(screen.getByRole("button", { name: "Apply to Editor" }));
    expect(props.onAccept).toHaveBeenCalledWith("final script");
  });

  it("drops an edit when a new generation starts, even if the result matches the old base", () => {
    const { rerender } = render(<AICreateViewer {...props} generatedScript="const a = 1;" />);
    act(() => mockEditorOnChange?.("const edited = 2;"));
    expect(screen.getByTestId("editor-value")).toHaveTextContent("const edited = 2;");

    rerender(<AICreateViewer {...props} generatedScript="" isStreaming streamingContent="const a = 1;" />);
    rerender(<AICreateViewer {...props} generatedScript="const a = 1;" />);

    expect(screen.getByTestId("editor-value")).toHaveTextContent("const a = 1;");
    fireEvent.click(screen.getByRole("button", { name: "Apply to Editor" }));
    expect(props.onAccept).toHaveBeenCalledWith("const a = 1;");
  });
});
