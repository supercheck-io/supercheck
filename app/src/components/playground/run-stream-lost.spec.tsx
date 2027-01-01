import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import Playground from "./index";

const mockSearchParams = new URLSearchParams();
const mockProjectContext = { currentProject: { userRole: "project_editor" } };
const mockSession = { data: { user: { id: "u" } }, refetch: jest.fn() };
const mockLocations = { locations: [], hasRestrictions: false, isLoading: false };

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warning: jest.fn() } }));
jest.mock("next/navigation", () => ({ useSearchParams: () => mockSearchParams, useRouter: () => ({ push: jest.fn() }) }));
jest.mock("./code-editor", () => ({ CodeEditor: () => null }));
jest.mock("./test-form", () => ({ TestForm: () => null }));
jest.mock("./ai-fix-button", () => ({ AIFixButton: () => null }));
jest.mock("./ai-diff-viewer", () => ({ AIDiffViewer: () => null }));
jest.mock("./guidance-modal", () => ({ GuidanceModal: () => null }));
jest.mock("./ai-create-button", () => ({ AICreateButton: () => null }));
jest.mock("./ai-create-viewer", () => ({ AICreateViewer: () => null }));
jest.mock("./performance-test-report", () => ({ PerformanceTestReport: () => null }));
jest.mock("./template-dialog", () => ({ TemplateDialog: () => null }));
jest.mock("./location-selection-dialog", () => ({ LocationSelectionDialog: () => null }));
jest.mock("./runtime-info-popover", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/shared/report-viewer", () => ({ ReportViewer: () => null }));
jest.mock("@/components/recorder", () => ({ RecordButton: () => null }));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => mockProjectContext }));
jest.mock("@/hooks/use-locations", () => ({ useAvailableLocations: () => mockLocations }));
jest.mock("@/hooks/use-executions", () => ({ notifyExecutionsChanged: jest.fn() }));
jest.mock("@/utils/auth-client", () => ({ useSession: () => mockSession }));
jest.mock("@/actions/requirements", () => ({ getRequirement: jest.fn() }));

class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static all: FakeEventSource[] = [];
  CONNECTING = 0;
  OPEN = 1;
  CLOSED = 2;
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  constructor(public url: string) {
    FakeEventSource.all.push(this);
  }
  addEventListener() {}
  removeEventListener() {}
  close() {
    this.readyState = 2;
  }
}

const browser = { title: "t", description: "d", script: "test('x', async () => {})", priority: "medium" as const, type: "browser" as const };
const passed = JSON.stringify({ status: "completed", derivedStatus: "passed", reportStatus: "passed", hasReport: true });

beforeEach(() => {
  jest.clearAllMocks();
  FakeEventSource.all = [];
  (global as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
  jest.spyOn(console, "error").mockImplementation(() => {});
  global.fetch = jest.fn(async (input: RequestInfo | URL) => ({
    ok: true,
    status: 200,
    // The run is finished on the server, whichever way the page asks.
    json: async () =>
      String(input) === "/api/validate-script" ? { valid: true } : String(input) === "/api/test" ? { testId: "run-1", runId: "run-1", testType: "browser" } : JSON.parse(passed),
  })) as unknown as typeof fetch;
});
afterEach(() => jest.useRealTimers());

async function run() {
  const view = render(<Playground initialTestData={browser} initialTestId="t1" />);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /^run$/i }));
  });
  await waitFor(() => expect(FakeEventSource.all).toHaveLength(1));
  return Object.assign(FakeEventSource.all[0], { unmount: view.unmount });
}

it("control: a drop the browser repairs itself still ends with the result", async () => {
  const stream = await run();
  act(() => {
    stream.readyState = 0;
    stream.onerror?.({});
  });
  act(() => stream.onmessage?.({ data: passed }));
  expect(toast.success).toHaveBeenCalledWith("Script execution passed", expect.anything());
});

it("shows the result when the reconnect is refused (a 502 during a deploy closes the stream for good)", async () => {
  const stream = await run();
  jest.useFakeTimers();
  act(() => {
    // The browser never retries after an answer other than 200.
    stream.readyState = 2;
    stream.onerror?.({});
  });
  // Two minutes, in which a new stream or a plain read can both deliver the finished run.
  for (let second = 0; second < 120; second += 5) {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5_000);
    });
    act(() => FakeEventSource.all.filter((s) => s.readyState !== 2).forEach((s) => s.onmessage?.({ data: passed })));
  }
  expect(toast.success).toHaveBeenCalledWith("Script execution passed", expect.anything());
});

/** Refuses every stream that is open now, as a server that is still down does. */
const refuse = () =>
  act(() =>
    FakeEventSource.all.filter((s) => s.readyState !== 2).forEach((s) => {
      s.readyState = 2;
      s.onerror?.({});
    }),
  );
const wait = (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));

it("waits longer after each refusal, up to 30 seconds, and says so once", async () => {
  await run();
  jest.useFakeTimers();
  for (const delay of [2, 4, 8, 16, 30, 30]) {
    const count = FakeEventSource.all.length;
    refuse();
    await wait(delay * 1000 - 1);
    expect(FakeEventSource.all).toHaveLength(count);
    await wait(1);
    expect(FakeEventSource.all).toHaveLength(count + 1);
  }
  expect(toast.info).toHaveBeenCalledTimes(1);
});

it("stops when the page closes", async () => {
  const { unmount } = await run();
  jest.useFakeTimers();
  refuse();
  unmount();
  await wait(120_000);
  expect(FakeEventSource.all).toHaveLength(1);
});

it("stops when the run ends", async () => {
  await run();
  jest.useFakeTimers();
  refuse();
  await wait(2000);
  act(() => FakeEventSource.all[1].onmessage?.({ data: passed }));
  await wait(120_000);
  expect(FakeEventSource.all).toHaveLength(2);
});

it("stops when the user cancels", async () => {
  await run();
  // The cancel button is only an icon, beside the running state.
  const cancel = document.querySelector<HTMLButtonElement>("button.bg-red-500")!;
  fireEvent.click(cancel);
  global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true }) })) as unknown as typeof fetch;
  jest.useFakeTimers();
  refuse();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Cancel Execution" }));
  });
  expect(toast.success).toHaveBeenCalledWith("Run cancelled", expect.anything());
  await wait(120_000);
  expect(FakeEventSource.all).toHaveLength(1);
});

it("stops after ten refusals in a row, checks the session on the way, and lets you run again", async () => {
  await run();
  jest.useFakeTimers();
  for (let i = 0; i < 11; i++) {
    refuse();
    await wait(30_000);
  }
  expect(FakeEventSource.all).toHaveLength(11);
  expect(mockSession.refetch).toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledWith("Could not follow this run", expect.anything());
  expect(screen.getByRole("button", { name: /^run$/i })).toBeEnabled();
});
