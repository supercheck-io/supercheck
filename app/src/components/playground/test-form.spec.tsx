import { cloneElement } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { compactStamp, TestForm } from "./test-form";

const push = jest.fn();
const invalidateQueries = jest.fn();
const saveTest = jest.fn();
const saveTagsMutateAsync = jest.fn();

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries }) }));
jest.mock("@/actions/save-test", () => ({ saveTest: (...a: unknown[]) => saveTest(...a), decodeTestScript: jest.fn() }));
jest.mock("@/actions/get-linked-requirement", () => ({ getLinkedTestRequirement: jest.fn().mockResolvedValue(null) }));
jest.mock("@/actions/delete-test", () => ({ deleteTest: jest.fn() }));
jest.mock("@/hooks/use-tests", () => ({ TESTS_QUERY_KEY: ["tests"], TEST_QUERY_KEY: ["test"] }));
jest.mock("@/hooks/use-requirements", () => ({ REQUIREMENTS_QUERY_KEY: ["requirements"] }));
jest.mock("@/hooks/use-dashboard", () => ({ DASHBOARD_QUERY_KEY: ["dashboard"] }));
// One array for every render, like the real hook: a new one each time re-renders the form forever.
const mockNoTags: never[] = [];
jest.mock("@/hooks/use-tags", () => ({
  useTags: () => ({ tags: mockNoTags, isLoading: false }),
  useTestTags: () => ({ testTags: mockNoTags, isSuccess: true, isFetchedAfterMount: true }),
  useTagMutations: () => ({ createTag: { mutateAsync: jest.fn() }, deleteTag: { mutateAsync: jest.fn() } }),
  useSaveTestTags: () => ({ mutateAsync: saveTagsMutateAsync }),
}));
jest.mock("@/components/ui/tag-selector", () => ({
  TagSelector: ({ onChange }: { onChange: (t: unknown[]) => void }) => (
    <button type="button" onClick={() => onChange([{ id: "tag1", name: "t", color: null }])}>
      pick tag
    </button>
  ),
}));

const testCase = { title: "T", description: "D", priority: "medium" as const, type: "browser" as const, script: "x" };

const form = (props: Partial<React.ComponentProps<typeof TestForm>> = {}) => (
  <TestForm
    testCase={testCase}
    setTestCase={jest.fn()}
    errors={{}}
    validateForm={() => true}
    editorContent="script"
    isRunning={false}
    setInitialEditorContent={jest.fn()}
    initialFormValues={testCase}
    initialEditorContent="script"
    testId="t1"
    isCurrentScriptValidated
    isCurrentScriptReadyToSave
    testExecutionStatus="passed"
    {...props}
  />
);

function renderForm() {
  const utils = render(form());
  fireEvent.click(screen.getByText("pick tag"));
  return utils;
}

beforeEach(() => {
  jest.clearAllMocks();
  saveTest.mockResolvedValue({ success: true });
});

it("invalidates the single-test cache after saving", async () => {
  saveTagsMutateAsync.mockResolvedValue(undefined);
  const { container } = renderForm();
  fireEvent.submit(container.querySelector("form")!);
  await waitFor(() => expect(push).toHaveBeenCalledWith("/tests/"));
  expect(invalidateQueries).toHaveBeenCalledWith(expect.objectContaining({ queryKey: ["test", "t1"] }));
});

it("opens the list with the new test named after the first save", async () => {
  saveTest.mockResolvedValue({ success: true, id: "new1" });
  const { container } = render(form({ testId: null }));
  fireEvent.submit(container.querySelector("form")!);
  await waitFor(() => expect(push).toHaveBeenCalledWith("/tests?saved=new1"));
});

it("does not report success or leave the form when saving tags fails", async () => {
  saveTagsMutateAsync.mockRejectedValue(new Error("403"));
  const { container } = renderForm();
  fireEvent.submit(container.querySelector("form")!);
  await waitFor(() => expect(toast.error).toHaveBeenCalled());
  expect(toast.success).not.toHaveBeenCalled();
  expect(push).not.toHaveBeenCalled();
});

const changedForm = (title: string, description: string, scriptValidated = true) => (
  <TestForm
    testCase={{ title, description, priority: "medium", type: "browser", script: "x" }}
    setTestCase={jest.fn()}
    errors={{}}
    validateForm={() => true}
    editorContent="script"
    isRunning={false}
    setInitialEditorContent={jest.fn()}
    initialFormValues={{ title: "Old", description: "Old", priority: "medium", type: "browser", script: "x" }}
    initialEditorContent="script"
    testId="t1"
    isCurrentScriptValidated={scriptValidated}
    isCurrentScriptReadyToSave={scriptValidated}
    testExecutionStatus={scriptValidated ? "passed" : "none"}
  />
);

it("says a title is needed when the edited test has none", () => {
  render(changedForm("", "D"));
  expect(screen.getByText("Add a title before saving")).toBeInTheDocument();
});

it("asks for the title before the script when both are missing", () => {
  render(changedForm("", "D", false));
  expect(screen.getByText("Add a title before saving")).toBeInTheDocument();
  expect(screen.queryByText("Run script to validate and save")).not.toBeInTheDocument();
});

it("says a description is needed when the edited test has none", () => {
  render(changedForm("T", ""));
  expect(screen.getByText("Add a description before saving")).toBeInTheDocument();
});

it("names the requirement a new test will be linked to, also when it loads after the form", () => {
  const form = changedForm("T", "D");
  const { rerender } = render(cloneElement(form, { testId: null }));
  expect(screen.getByText("Not Linked")).toBeInTheDocument();
  rerender(cloneElement(form, { testId: null, linkedRequirement: { id: "r1", title: "Users can pay" } }));
  expect(screen.getByRole("link", { name: "Users can pay" })).toBeInTheDocument();
  expect(screen.queryByText("Not Linked")).not.toBeInTheDocument();
});

describe("compactStamp", () => {
  const now = new Date(2026, 10, 19, 12, 0);
  it("drops the year in the current year so the date fits on one line", () => {
    expect(compactStamp(new Date(2026, 10, 18, 10, 28), now)).toBe("Nov 18, 10:28 AM");
  });
  it("adds the year and keeps the time for an older date, and flags a bad value", () => {
    expect(compactStamp(new Date(2025, 0, 3, 9, 0), now)).toBe("Jan 3, 2025, 9:00 AM");
    expect(compactStamp("not a date", now)).toBe("Invalid date");
  });
});

it.each([
  ["title", { title: "New" }],
  ["description", { description: "New" }],
  ["priority", { priority: "high" as const }],
])("reports an unsaved %s, so leaving can ask first", (_field, change) => {
  const onDetailsChanged = jest.fn();
  const view = render(form({ onDetailsChanged }));
  expect(onDetailsChanged).toHaveBeenLastCalledWith(false);
  view.rerender(form({ onDetailsChanged, testCase: { ...testCase, ...change } }));
  expect(onDetailsChanged).toHaveBeenLastCalledWith(true);
});

it("reports unsaved tags, but not a k6 location, which is never saved", () => {
  const onDetailsChanged = jest.fn();
  const k6 = { ...testCase, type: "performance" as const, location: "global" };
  render(form({ onDetailsChanged, testCase: { ...k6, location: "eu" }, initialFormValues: k6, performanceLocation: "eu" }));
  expect(onDetailsChanged).toHaveBeenLastCalledWith(false);
  fireEvent.click(screen.getByText("pick tag"));
  expect(onDetailsChanged).toHaveBeenLastCalledWith(true);
});
