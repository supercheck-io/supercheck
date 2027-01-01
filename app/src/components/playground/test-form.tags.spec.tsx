import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TestForm } from "./test-form";

// The real tag hooks run here; only the network is replaced.
const mockRouter = { push: jest.fn() };
const mockProject = { currentProject: { id: "p1", userRole: "project_admin" } };
const mockSession = { data: { user: { id: "u1" } } };
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("next/navigation", () => ({ useRouter: () => mockRouter }));
jest.mock("@/actions/save-test", () => ({ saveTest: jest.fn(async () => ({ success: true })), decodeTestScript: jest.fn() }));
jest.mock("@/actions/get-linked-requirement", () => ({ getLinkedTestRequirement: jest.fn().mockResolvedValue(null) }));
jest.mock("@/actions/delete-test", () => ({ deleteTest: jest.fn() }));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => mockProject, useOpenedProjectId: () => "p1" }));
jest.mock("@/utils/auth-client", () => ({ useSession: () => mockSession }));
jest.mock("@/components/ui/tag-selector", () => ({
  TagSelector: ({ value, onChange, disabled }: { value: { id: string }[]; onChange: (t: unknown[]) => void; disabled?: boolean }) => (
    <button type="button" disabled={disabled} onClick={() => onChange([...value, { id: "new", name: "new", color: null }])}>
      add tag to {value.map((tag) => tag.id).join(",") || "nothing"}
    </button>
  ),
}));

const tag = (id: string) => ({ id, name: id, color: null });
const testCase = { title: "T", description: "D", priority: "medium" as const, type: "browser" as const, script: "x" };

/** Opens the test, adds the tag "new" and saves. The server starts with "smoke" and "checkout"; returns what it holds after each save. */
async function addTagAndSave(readTags: () => { ok: boolean; body: unknown }, cached?: unknown[], beforeEdit?: () => Promise<void>) {
  const sent: string[][] = [];
  let stored = ["smoke", "checkout"];
  const read = jest.fn(readTags);
  global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/tests/t1/tags") {
      if (init?.method && init.method !== "GET") {
        const body = JSON.parse(String(init.body));
        stored = init.method === "POST" ? body.tagIds : [...stored.filter((id) => !body.remove.includes(id)), ...body.add];
        sent.push(stored);
        return { ok: true, status: 200, json: async () => [] };
      }
      const { ok, body } = read();
      return { ok, status: ok ? 200 : 500, json: async () => body };
    }
    return { ok: true, status: 200, json: async () => [tag("smoke"), tag("checkout"), tag("new")] };
  }) as unknown as typeof fetch;
  // Longer than the test, like the app's own cache.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30 * 60_000 } } });
  if (cached) client.setQueryData(["test-tags", "p1", "t1"], cached);
  const { container } = render(
    <QueryClientProvider client={client}>
      <TestForm
        testCase={testCase} setTestCase={jest.fn()} errors={{}} validateForm={() => true} editorContent="script" isRunning={false}
        setInitialEditorContent={jest.fn()} initialFormValues={testCase} initialEditorContent="script" testId="t1"
        isCurrentScriptValidated isCurrentScriptReadyToSave testExecutionStatus="passed"
      />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(read).toHaveBeenCalled());
  await waitFor(() => expect(client.isFetching()).toBe(0));
  await new Promise((resolve) => setTimeout(resolve, 20));
  await beforeEdit?.();
  fireEvent.click(screen.getByText(/^add tag to/));
  fireEvent.submit(container.querySelector("form")!);
  await waitFor(() => expect(sent.length).toBeGreaterThan(0), { timeout: 1500 }).catch(() => undefined);
  client.clear();
  return sent;
}

it("control: adding a tag keeps the tags the test has", async () => {
  expect(await addTagAndSave(() => ({ ok: true, body: [tag("smoke"), tag("checkout")] }))).toEqual([["smoke", "checkout", "new"]]);
});

it("never replaces the test's tags with a list made while they could not be read", async () => {
  const sent = await addTagAndSave(() => ({ ok: false, body: { error: "Internal server error" } }));
  expect(sent.filter((ids) => !ids.includes("smoke") || !ids.includes("checkout"))).toEqual([]);
});

it("keeps a tag a teammate added since this browser last opened the test", async () => {
  const sent = await addTagAndSave(() => ({ ok: true, body: [tag("smoke"), tag("checkout")] }), [tag("smoke")]);
  expect(sent.filter((ids) => !ids.includes("checkout"))).toEqual([]);
});

it("offers Retry when the tags could not be read, and then saves normally", async () => {
  let down = true;
  const sent = await addTagAndSave(() => (down ? { ok: false, body: {} } : { ok: true, body: [tag("smoke"), tag("checkout")] }), undefined, async () => {
    expect(screen.getByText(/^add tag to/)).toBeDisabled();
    down = false;
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    await waitFor(() => expect(screen.getByText(/^add tag to/)).toBeEnabled());
  });
  expect(sent).toEqual([["smoke", "checkout", "new"]]);
});
