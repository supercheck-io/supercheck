import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { TextEncoder } from "node:util";
import { AICreateButton } from "./ai-create-button";
import { AICreateViewer } from "./ai-create-viewer";
import { AIDiffViewer } from "./ai-diff-viewer";
import { AIFixButton } from "./ai-fix-button";
import { AIK6AnalyzeButton } from "@/components/runs/analytics/ai-k6-analyze-button";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }));
jest.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: "dark" }) }));
jest.mock("@monaco-editor/react", () => ({
  loader: { config: jest.fn() },
  useMonaco: () => null,
  Editor: ({ value, onChange }: { value: string; onChange?: (value: string) => void }) => (
    <textarea aria-label="Generated code" value={value} onChange={(event) => onChange?.(event.target.value)} />
  ),
  // Like the library: onMount with the editor, and on unmount dispose the models (unless kept), then the editor.
  DiffEditor: (props: { modified: string; onMount?: (e: unknown) => void; keepCurrentOriginalModel?: boolean; keepCurrentModifiedModel?: boolean }) => {
    const { useEffect } = jest.requireActual("react");
    useEffect(() => {
      const editor = mockDiffEditor();
      props.onMount?.(editor);
      return () => {
        if (!props.keepCurrentOriginalModel) editor.getModel().original.dispose();
        if (!props.keepCurrentModifiedModel) editor.getModel().modified.dispose();
        editor.dispose();
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps -- mount/unmount only, like the library
    }, []);
    return <pre>{props.modified}</pre>;
  },
}));

const disposeOrder: string[] = [];
function mockModel(name: string) {
  let disposed = false;
  return { isDisposed: () => disposed, dispose: () => { disposed = true; disposeOrder.push(name); } };
}
// What the diff editor's modified side holds; tests set it to mimic a garbled programmatic stream.
let mockEditorText = "";
const mockEditorEvents: { change?: () => void } = {};
function mockDiffEditor() {
  const listeners: (() => void)[] = [];
  const models = { original: mockModel("original"), modified: mockModel("modified") };
  const inner = {
    updateOptions: jest.fn(), focus: jest.fn(), setScrollPosition: jest.fn(), getValue: () => mockEditorText,
    onDidChangeModelContent: (fn: () => void) => { mockEditorEvents.change = fn; },
  };
  return {
    getModel: () => models,
    getModifiedEditor: () => inner,
    getOriginalEditor: () => inner,
    updateOptions: jest.fn(),
    onDidDispose: (fn: () => void) => listeners.push(fn),
    dispose: () => { disposeOrder.push("editor"); listeners.forEach((fn) => fn()); },
  };
}

describe("AI create dialog", () => {
  const props = { currentScript: "existing script", testType: "api", isVisible: true, initialIsOpen: true, onAICreateSuccess: jest.fn() };

  it("retains template guidance and both examples outside the input", () => {
    render(<AICreateButton {...props} />);
    expect(screen.getByText(/Choose the right template in Playground first/)).toBeInTheDocument();
    expect(screen.getByText("Playwright API test example:")).toBeInTheDocument();
    expect(screen.getByText("k6 performance test example:")).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(screen.getByRole("button", { name: "Generate" })).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "   short   " } });
    expect(screen.getByRole("button", { name: "Generate" })).toBeDisabled();
  });

  it("keeps the browser recorder recommendation", () => {
    render(<AICreateButton {...props} testType="browser" />);
    expect(screen.getByRole("link", { name: "Playwright Recorder" })).toHaveAttribute("href", "https://chromewebstore.google.com/detail/playwright-crx/jambeljnbnfbkcpnoiaedcabbgmnnlcd");
  });

  it("preserves requirement prompts and blocks generation while they load", () => {
    const { rerender } = render(<AICreateButton {...props} isLoadingPrompt />);
    expect(screen.getByRole("button", { name: "Generate" })).toBeDisabled();
    rerender(<AICreateButton {...props} initialPrompt="Verify the configured API returns status 200." />);
    expect(screen.getByRole("textbox")).toHaveValue("Verify the configured API returns status 200.");
  });

  it("keeps the request, streaming callbacks, and generated result contract", async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      body: { getReader: () => ({
        read: jest.fn().mockResolvedValueOnce({ done: false, value: new TextEncoder().encode('data: {"type":"content","content":"GENERATED_SCRIPT: ```js\\nconst result = true;\\n```\\nEXPLANATION: Checks the result."}\n\ndata: {"type":"done"}\n\n') }).mockResolvedValue({ done: true }),
        releaseLock: jest.fn(),
      }) },
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;
    const onAICreateSuccess = jest.fn();
    const onStreamingUpdate = jest.fn();
    const onStreamingEnd = jest.fn();
    try {
      render(<AICreateButton {...props} onAICreateSuccess={onAICreateSuccess} onStreamingUpdate={onStreamingUpdate} onStreamingEnd={onStreamingEnd} initialPrompt="Check the API response." />);
      fireEvent.click(screen.getByRole("button", { name: "Generate" }));
      await waitFor(() => expect(onAICreateSuccess).toHaveBeenCalledWith("const result = true;", "Checks the result."));
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ userRequest: "Check the API response.", testType: "api", currentScript: "existing script" });
      expect(onStreamingUpdate).toHaveBeenCalled();
      expect(onStreamingEnd).toHaveBeenCalledWith(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("says that nothing was generated when the answer holds no script", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = jest.fn().mockResolvedValue({
      ok: true,
      body: { getReader: () => ({
        read: jest.fn().mockResolvedValueOnce({ done: false, value: new TextEncoder().encode('data: {"type":"content","content":"I cannot do that."}\n\ndata: {"type":"done"}\n\n') }).mockResolvedValue({ done: true }),
        releaseLock: jest.fn(),
      }) },
    });
    const onAICreateSuccess = jest.fn();
    const onStreamingEnd = jest.fn();
    try {
      render(<AICreateButton {...props} onAICreateSuccess={onAICreateSuccess} onStreamingEnd={onStreamingEnd} initialPrompt="Check the API response." />);
      fireEvent.click(screen.getByRole("button", { name: "Generate" }));
      await waitFor(() => expect(onStreamingEnd).toHaveBeenCalledWith(false));
      expect(onAICreateSuccess).not.toHaveBeenCalled();
    } finally {
      jest.mocked(toast.error).mockClear();
      globalThis.fetch = originalFetch;
    }
  });

  it("explains a required subscription instead of reporting the service unavailable", async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: false,
      status: 402,
      statusText: "Payment Required",
      json: async () => ({
        success: false,
        reason: "subscription_required",
        message: "Subscription required to use AI features",
      }),
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;
    try {
      render(<AICreateButton {...props} initialPrompt="Check the API response." />);
      fireEvent.click(screen.getByRole("button", { name: "Generate" }));

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith("Subscription required", {
          description: "Subscription required to use AI features",
        })
      );
      expect(toast.error).not.toHaveBeenCalledWith(
        "AI create service unavailable",
        expect.anything()
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("falls back to the subscription explanation when a 402 carries no message", async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: false,
      status: 402,
      statusText: "Payment Required",
      json: async () => ({
        success: false,
        reason: "subscription_required",
      }),
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;
    try {
      render(<AICreateButton {...props} initialPrompt="Check the API response." />);
      fireEvent.click(screen.getByRole("button", { name: "Generate" }));

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith("Subscription required", {
          description: "An active subscription is required to use AI create.",
        })
      );
      expect(toast.error).not.toHaveBeenCalledWith(
        "AI create service unavailable",
        expect.anything()
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("AI requests refused with a 429", () => {
  const advice = "You've used all 100 AI credits included in your trial. Subscribe to keep using AI features.";
  const fallback = "You have used all your AI credits for this period. Upgrade your plan or wait for the next billing cycle.";
  const originalFetch = globalThis.fetch;
  const refuse = (body: object) => {
    globalThis.fetch = jest.fn().mockResolvedValue({ ok: false, status: 429, statusText: "Too Many Requests", json: async () => body });
  };
  beforeEach(() => jest.mocked(toast.error).mockClear());
  afterEach(() => { globalThis.fetch = originalFetch; });

  const surfaces = [
    ["AI create", () => {
      render(<AICreateButton currentScript="" testType="api" isVisible initialIsOpen onAICreateSuccess={jest.fn()} initialPrompt="Check the API response." />);
      fireEvent.click(screen.getByRole("button", { name: "Generate" }));
    }],
    ["AI fix", () => {
      render(<AIFixButton testId="t1" failedScript="test" testType="browser" isVisible onAIFixSuccess={jest.fn()} onShowGuidance={jest.fn()} />);
      fireEvent.click(screen.getByRole("button", { name: /AI Fix/ }));
    }],
  ] as const;

  it.each(surfaces)("%s says what to do when the AI credits are used up", async (_name, start) => {
    refuse({ reason: "ai_credits_exhausted", message: advice });
    start();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("AI credits exhausted", { description: advice }));
  });

  it.each(surfaces)("%s still says what to do when the response carries no message", async (_name, start) => {
    refuse({ reason: "ai_credits_exhausted" });
    start();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("AI credits exhausted", { description: fallback }));
  });

  it.each(surfaces)("%s asks to wait when requests come too fast", async (_name, start) => {
    refuse({ reason: "rate_limited", message: "Too many" });
    start();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Rate limit exceeded", { description: expect.stringContaining("Please wait") }));
  });

  it.each([
    ["the credit message", { reason: "ai_credits_exhausted", message: advice }, advice],
    ["a wait message without one", {}, "Too many requests. Please wait before trying again."],
  ])("k6 comparison analysis shows %s", async (_name, body, shown) => {
    refuse(body);
    const run = { runId: "r1" } as never;
    render(<AIK6AnalyzeButton baselineRun={run} compareRun={run} jobName="Load" />);
    fireEvent.click(screen.getByRole("button", { name: /AI/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(shown));
  });
});

describe("AI review dialogs", () => {
  it("applies edits to generated code through the existing callback", async () => {
    const onAccept = jest.fn();
    render(<AICreateViewer currentScript="original" generatedScript="generated" explanation="Review the result." isVisible onAccept={onAccept} onReject={jest.fn()} onClose={jest.fn()} />);
    expect(screen.getByRole("dialog", { name: "Supercheck AI - Generated Script" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Generated code" })).toHaveValue("generated"));
    fireEvent.change(screen.getByRole("textbox", { name: "Generated code" }), { target: { value: "edited script" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply to Editor" }));
    expect(onAccept).toHaveBeenCalledWith("edited script");
  });

  it.each(["create", "fix"])("prevents closing or applying the %s review while streaming", (kind) => {
    const onClose = jest.fn();
    const common = { explanation: "", isVisible: true, isStreaming: true, onAccept: jest.fn(), onReject: jest.fn(), onClose };
    render(kind === "create" ? <AICreateViewer {...common} currentScript="original" generatedScript="" /> : <AIDiffViewer {...common} originalScript="original" fixedScript="" />);
    expect(screen.getByRole("button", { name: "Close" })).toBeDisabled();
    expect(screen.getByRole("button", { name: kind === "create" ? "Generating..." : "Accept & Apply" })).toBeDisabled();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("disposes the diff models after the editor each time the fix dialog closes", async () => {
    disposeOrder.length = 0;
    const common = { originalScript: "a", fixedScript: "b", explanation: "", onAccept: jest.fn(), onReject: jest.fn(), onClose: jest.fn() };
    const { rerender } = render(<AIDiffViewer {...common} isVisible />);
    rerender(<AIDiffViewer {...common} isVisible={false} />);
    await waitFor(() => expect(disposeOrder).toEqual(["editor", "original", "modified"]));
  });

  it("applies the generated fix, not a garbled editor buffer, unless the person changed it", () => {
    const onAccept = jest.fn();
    const fix = "await expect(page.locator('h1')).toBeVisible();";
    const common = { originalScript: "a", fixedScript: fix, explanation: "", isVisible: true, onAccept, onReject: jest.fn(), onClose: jest.fn() };
    // The editor reports a change whose text is what the dialog fed it: not an edit, even if the buffer is garbled later.
    mockEditorText = fix;
    const { rerender } = render(<AIDiffViewer {...common} />);
    mockEditorEvents.change?.();
    mockEditorText = "await expect(page.locator('h1')).\n});\ntoBeVisible();";
    fireEvent.click(screen.getByRole("button", { name: "Accept & Apply" }));
    expect(onAccept).toHaveBeenLastCalledWith(fix);
    // A real change (any edit path) is kept.
    mockEditorText = "await expect(page.locator('h2')).toBeVisible();";
    mockEditorEvents.change?.();
    fireEvent.click(screen.getByRole("button", { name: "Accept & Apply" }));
    expect(onAccept).toHaveBeenLastCalledWith("await expect(page.locator('h2')).toBeVisible();");
    // The next fix starts unedited.
    const next = "await expect(page).toHaveTitle('Example');";
    rerender(<AIDiffViewer {...common} fixedScript={next} />);
    mockEditorText = "garbled";
    fireEvent.click(screen.getByRole("button", { name: "Accept & Apply" }));
    expect(onAccept).toHaveBeenLastCalledWith(next);
    mockEditorText = "";
  });

});
