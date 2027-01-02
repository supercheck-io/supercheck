import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRequirement, getLinkedTests, syncRequirementTests, updateRequirement } from "@/actions/requirements";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RequirementForm, requirementFormSchema } from "./requirement-form";

const mockReplace = jest.fn();
let mockUserRole = "project_admin";
const mockSaveRequirementTags = jest.fn();
const mockNoTags: never[] = [];
const mockPush = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush, replace: mockReplace, refresh: jest.fn() }) }));
jest.mock("@/actions/requirements", () => ({
  // Never resolves: the linked-tests query stays pending, which is when the old default looped.
  getLinkedTests: jest.fn(() => new Promise(() => {})),
  createRequirement: jest.fn(),
  updateRequirement: jest.fn(),
  syncRequirementTests: jest.fn(),
  deleteRequirement: jest.fn(),
}));
jest.mock("@/hooks/use-tags", () => ({
  useTags: () => ({ tags: [], isLoading: false }),
  // Stable like the real hook (a new [] each render would loop the tag-reset effect).
  useRequirementTags: () => ({ requirementTags: mockNoTags, isSuccess: true, isFetchedAfterMount: true }),
  useTagMutations: () => ({ createTag: { mutateAsync: jest.fn() }, deleteTag: { mutateAsync: jest.fn() } }),
  useSaveRequirementTags: () => ({ mutateAsync: mockSaveRequirementTags }),
}));
jest.mock("@/hooks/use-project-context", () => ({
  useProjectContext: () => ({ currentProject: { id: "p1", userRole: mockUserRole } }),
  useOpenedProjectId: () => "p1",
}));
jest.mock("@/utils/auth-client", () => ({ useSession: () => ({ data: { user: { id: "u1" } } }) }));
jest.mock("@/components/shared/test-selector", () => ({
  __esModule: true,
  default: ({ headerActions, onTestsSelected }: { headerActions?: React.ReactNode; onTestsSelected?: (tests: { id: string }[]) => void }) => (
    <>
      {headerActions}
      <button type="button" onClick={() => onTestsSelected?.([{ id: "t1" }])}>Link test</button>
    </>
  ),
}));
jest.mock("@/components/ui/tag-selector", () => ({
  TagSelector: ({ onChange }: { onChange: (tags: Array<{ id: string; name: string; color: null }>) => void }) => (
    <button type="button" onClick={() => onChange([{ id: "t1", name: "qa", color: null }])}>
      Select tag
    </button>
  ),
}));
const toastError = jest.fn();
jest.mock("sonner", () => ({ toast: { error: (...a: unknown[]) => toastError(...a), success: jest.fn() } }));

it("does not loop re-rendering while the linked tests are still loading", async () => {
  const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <RequirementForm
        mode="edit"
        defaultValues={{ id: "req-1", title: "Login works", description: "Users can sign in", priority: "medium" }}
      />
    </QueryClientProvider>,
  );
  expect(await screen.findByDisplayValue("Login works")).toBeInTheDocument();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const loopErrors = errorSpy.mock.calls.filter((args) => String(args[0]).includes("Maximum update depth"));
  errorSpy.mockRestore();
  client.clear();
  expect(loopErrors).toHaveLength(0);
});

it("keeps Save off when the linked tests failed to load, and offers a retry", async () => {
  (getLinkedTests as jest.Mock).mockRejectedValueOnce(new Error("Failed to load linked tests"));
  (getLinkedTests as jest.Mock).mockResolvedValueOnce([]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <RequirementForm
        mode="edit"
        defaultValues={{ id: "req-1", title: "Login works", description: "Users can sign in", priority: "medium" }}
      />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(client.getQueryState(["requirement-linked-tests", "req-1"])?.status).toBe("error"));
  expect(screen.getByRole("button", { name: /save changes/i })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: /retry/i }));
  await waitFor(() => expect(screen.getByRole("button", { name: /save changes/i })).toBeEnabled());
  expect(updateRequirement).not.toHaveBeenCalled();
  expect(syncRequirementTests).not.toHaveBeenCalled();
  client.clear();
});

function renderEdit(client: QueryClient) {
  return render(
    <QueryClientProvider client={client}>
      <RequirementForm
        mode="edit"
        defaultValues={{ id: "req-1", title: "Login works", description: "Users can sign in", priority: "medium" }}
      />
    </QueryClientProvider>,
  );
}

it("saves a requirement with no linked tests without touching links", async () => {
  mockUserRole = "project_admin";
  (getLinkedTests as jest.Mock).mockResolvedValueOnce([]);
  (updateRequirement as jest.Mock).mockResolvedValueOnce({ success: true });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  renderEdit(client);
  await waitFor(() => expect(client.getQueryState(["requirement-linked-tests", "req-1"])?.status).toBe("success"));
  fireEvent.click(screen.getByRole("button", { name: /save changes/i }));
  await waitFor(() => expect(updateRequirement).toHaveBeenCalled());
  expect(syncRequirementTests).not.toHaveBeenCalled();
  client.clear();
});

it("keeps Save off on a cached link list until this visit's refetch has landed, then enables it", async () => {
  let resolveLinks: (value: unknown[]) => void = () => {};
  (getLinkedTests as jest.Mock).mockImplementationOnce(() => new Promise((resolve) => (resolveLinks = resolve)));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  // Cached from an earlier visit: it could be missing links, so it never counts as loaded.
  client.setQueryData(["requirement-linked-tests", "req-1"], []);
  renderEdit(client);
  await screen.findByDisplayValue("Login works");
  expect(screen.getByRole("button", { name: /loading linked tests/i })).toBeDisabled();
  resolveLinks([]);
  await waitFor(() => expect(screen.getByRole("button", { name: /save changes/i })).toBeEnabled());
  client.clear();
});

it("saves with the existing links kept once a slow fetch lands (no link is removed)", async () => {
  let resolveLinks: (value: unknown[]) => void = () => {};
  (getLinkedTests as jest.Mock).mockImplementationOnce(() => new Promise((resolve) => (resolveLinks = resolve)));
  (updateRequirement as jest.Mock).mockClear();
  (syncRequirementTests as jest.Mock).mockClear();
  (updateRequirement as jest.Mock).mockResolvedValueOnce({ success: true });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  renderEdit(client);
  await screen.findByDisplayValue("Login works");
  expect(screen.getByRole("button", { name: /loading linked tests/i })).toBeDisabled();
  resolveLinks([{ id: "t1", title: "T1", name: "T1", type: "browser", description: null, tags: [] }]);
  const save = await screen.findByRole("button", { name: /save changes/i });
  await waitFor(() => expect(save).toBeEnabled());
  fireEvent.click(save);
  await waitFor(() => expect(updateRequirement).toHaveBeenCalled());
  expect(syncRequirementTests).not.toHaveBeenCalled();
  client.clear();
});

it("still refuses a submit that bypasses the disabled button before this visit's links have loaded", async () => {
  toastError.mockClear();
  (updateRequirement as jest.Mock).mockClear();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const { container } = renderEdit(client);
  await screen.findByDisplayValue("Login works");
  fireEvent.submit(container.querySelector("form")!);
  await waitFor(() => expect(toastError).toHaveBeenCalledWith("Linked tests haven't loaded yet", expect.anything()));
  expect(updateRequirement).not.toHaveBeenCalled();
  client.clear();
});

describe("requirementFormSchema matches the server limits", () => {
  const base = { title: "Login works", priority: "medium" as const };
  it("rejects a blank title", () => {
    expect(requirementFormSchema.safeParse({ ...base, title: "  " }).success).toBe(false);
  });
  it("accepts a missing, empty or short description", () => {
    expect(requirementFormSchema.safeParse(base).success).toBe(true);
    expect(requirementFormSchema.safeParse({ ...base, description: "" }).success).toBe(true);
    expect(requirementFormSchema.safeParse({ ...base, description: "short" }).success).toBe(true);
    expect(requirementFormSchema.safeParse({ ...base, description: null }).success).toBe(true);
  });
  it("caps the description at 10000 and the title at 500 characters", () => {
    expect(requirementFormSchema.safeParse({ ...base, description: "a".repeat(10000) }).success).toBe(true);
    expect(requirementFormSchema.safeParse({ ...base, description: "a".repeat(10001) }).success).toBe(false);
    expect(requirementFormSchema.safeParse({ ...base, title: "a".repeat(500) }).success).toBe(true);
    expect(requirementFormSchema.safeParse({ ...base, title: "a".repeat(501) }).success).toBe(false);
  });
});

it("sends a cleared description as null", async () => {
  (updateRequirement as jest.Mock).mockResolvedValue({ success: true });
  (getLinkedTests as jest.Mock).mockResolvedValueOnce([]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const { container } = renderEdit(client);
  fireEvent.change(await screen.findByDisplayValue("Users can sign in"), { target: { value: "" } });
  await waitFor(() => expect(client.getQueryState(["requirement-linked-tests", "req-1"])?.status).toBe("success"));
  fireEvent.submit(container.querySelector("form")!);
  await waitFor(() => expect(updateRequirement).toHaveBeenCalledWith(expect.objectContaining({ description: null })));
  client.clear();
});

it("hides Delete for a user without requirement delete permission", async () => {
  mockUserRole = "project_viewer";
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const viewer = renderEdit(client);
  expect(await screen.findByDisplayValue("Login works")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /^delete$/i })).toBeNull();
  viewer.unmount();

  mockUserRole = "project_admin";
  renderEdit(client);
  expect(await screen.findByRole("button", { name: /^delete$/i })).toBeInTheDocument();
  client.clear();
});

it("warns and stays on the form when saving the changed tags fails", async () => {
  mockReplace.mockClear();
  toastError.mockClear();
  (getLinkedTests as jest.Mock).mockResolvedValueOnce([]);
  (updateRequirement as jest.Mock).mockResolvedValueOnce({ success: true });
  mockSaveRequirementTags.mockRejectedValueOnce(new Error("tags failed"));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  renderEdit(client);
  await waitFor(() => expect(client.getQueryState(["requirement-linked-tests", "req-1"])?.status).toBe("success"));
  fireEvent.click(screen.getByRole("button", { name: "Select tag" }));
  fireEvent.click(screen.getByRole("button", { name: /save changes/i }));

  await waitFor(() => expect(mockSaveRequirementTags).toHaveBeenCalled());
  await waitFor(() =>
    expect(toastError).toHaveBeenCalledWith(
      "Requirement saved, but its tags could not be saved",
      expect.anything(),
    ),
  );
  expect(mockReplace).not.toHaveBeenCalled();
  client.clear();
});


it("on create, still saves the tags and opens the new requirement when its tests fail to link", async () => {
  mockPush.mockClear();
  toastError.mockClear();
  mockSaveRequirementTags.mockClear();
  (createRequirement as jest.Mock).mockResolvedValueOnce({ success: true, id: "req-new" });
  (syncRequirementTests as jest.Mock).mockResolvedValueOnce({ success: false, error: "link failed" });
  mockSaveRequirementTags.mockResolvedValueOnce(undefined);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <RequirementForm mode="create" />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByPlaceholderText("User should be able to..."), { target: { value: "Checkout works" } });
  fireEvent.click(screen.getByRole("button", { name: "Link test" }));
  fireEvent.click(screen.getByRole("button", { name: "Select tag" }));
  fireEvent.click(screen.getByRole("button", { name: /create requirement/i }));

  await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/requirements/edit/req-new"));
  expect(mockSaveRequirementTags).toHaveBeenCalled();
  expect(toastError).toHaveBeenCalledWith("Requirement created, but its tests could not be linked", expect.anything());
  client.clear();
});

it("names the priority select", () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <RequirementForm mode="create" />
    </QueryClientProvider>,
  );
  expect(screen.getByRole("combobox", { name: "Priority" })).toBeInTheDocument();
  client.clear();
});

it("sends the loaded version and shows a refusal; after its own save it sends that save's version", async () => {
  mockUserRole = "project_editor";
  toastError.mockClear();
  (updateRequirement as jest.Mock).mockReset();
  (getLinkedTests as jest.Mock).mockResolvedValue([]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <RequirementForm mode="edit" updatedAt={new Date("2026-01-01T00:00:00.000Z")} defaultValues={{ id: "req-1", title: "Login works", priority: "medium" }} />
    </QueryClientProvider>,
  );
  const save = async () => {
    const button = await screen.findByRole("button", { name: /save changes/i });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
  };
  const sent = (call: number) => (updateRequirement as jest.Mock).mock.calls[call][0].expectedUpdatedAt;

  (updateRequirement as jest.Mock).mockResolvedValueOnce({ success: false, error: "Requirement changed since you opened it — reload" });
  await save();
  await waitFor(() => expect(toastError).toHaveBeenCalledWith("Failed to save requirement", { description: "Requirement changed since you opened it — reload" }));
  expect(sent(0)).toBe("2026-01-01T00:00:00.000Z");

  // The requirement is saved, its tags are not: the form stays open for a retry.
  (updateRequirement as jest.Mock).mockResolvedValue({ success: true, updatedAt: "2026-01-02T00:00:00.000Z" });
  mockSaveRequirementTags.mockRejectedValueOnce(new Error("tags failed"));
  fireEvent.click(screen.getByRole("button", { name: "Select tag" }));
  await save();
  await waitFor(() => expect(toastError).toHaveBeenCalledWith("Requirement saved, but its tags could not be saved", expect.anything()));
  await save();
  await waitFor(() => expect(updateRequirement).toHaveBeenCalledTimes(3));
  expect(sent(2)).toBe("2026-01-02T00:00:00.000Z");
  client.clear();
});

it.each(["create", "edit"] as const)("keeps the %s button off for a viewer and says why", async (mode) => {
  mockUserRole = "project_viewer";
  (getLinkedTests as jest.Mock).mockResolvedValue([]);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <RequirementForm mode={mode} defaultValues={mode === "edit" ? { id: "req-1", title: "Login works", priority: "medium" } : undefined} />
    </QueryClientProvider>,
  );
  const button = await screen.findByRole("button", { name: mode === "create" ? "Create requirement" : "Save changes" });
  expect(button).toBeDisabled();
  expect(button).toHaveAttribute("title", `Insufficient permissions to ${mode} requirements`);
  client.clear();
});

it("pins the opened project when creating a requirement", async () => {
  mockUserRole = "project_admin";
  (createRequirement as jest.Mock).mockResolvedValueOnce({ id: "", success: false, error: "Project changed in another tab" });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <RequirementForm mode="create" />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByPlaceholderText("User should be able to..."), { target: { value: "Login works" } });
  fireEvent.click(screen.getByRole("button", { name: /create requirement/i }));
  await waitFor(() => expect(toastError).toHaveBeenCalledWith("Failed to save requirement", { description: "Project changed in another tab" }));
  expect((createRequirement as jest.Mock).mock.calls.at(-1)![1]).toBe("p1");
  expect(screen.getByDisplayValue("Login works")).toBeInTheDocument();
  client.clear();
});
