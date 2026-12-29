/** The real page, form and permission query: the form opens on cached permissions, then the fresh ones arrive. */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MONITOR_PERMISSIONS_KEY } from "@/hooks/use-monitor-details";
import EditMonitorPage from "./page";

jest.mock("@/hooks/use-tags", () => ({ useMonitorTags: () => ({}), useSaveMonitorTags: () => ({ mutateAsync: jest.fn() }) }));
jest.mock("@/components/monitors/monitor-tags-field", () => ({ MonitorTagsField: () => null }));
jest.mock("@/components/monitors/location-config-section", () => ({ LocationConfigSection: () => null }));
jest.mock("@/components/shared/test-selector", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/alerts/alert-settings", () => ({ AlertSettings: () => null }));
jest.mock("@/components/page-breadcrumbs", () => ({ PageBreadcrumbs: () => null }));
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
const mockSearchParams = new URLSearchParams();
jest.mock("next/navigation", () => ({ useRouter: () => mockRouter, useSearchParams: () => mockSearchParams }));
jest.mock("@/hooks/use-project-context", () => ({
  useProjectContext: () => ({ currentProject: { id: "p1", userRole: "project_editor" } }),
  useOpenedProjectId: () => "p1",
}));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxMonitorNotificationChannels: 5 }) }));
jest.mock("@/hooks/use-locations", () => ({ useAvailableLocations: () => ({ locations: [], isLoading: false }) }));
jest.mock("@/hooks/use-tests", () => ({ useTest: () => ({ data: undefined }) }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

it("keeps what was typed when the permission check answers after the form has opened", async () => {
  const params = Promise.resolve({ id: "m1" });
  const client = new QueryClient();
  client.setQueryData([...MONITOR_PERMISSIONS_KEY, "m1"], { userRole: "project_editor", canEdit: true, canDelete: true, canToggle: true });
  let answerPermissions!: (value: unknown) => void;
  global.fetch = jest.fn((url: string) =>
    url.endsWith("/permissions")
      ? new Promise((resolve) => { answerPermissions = resolve; })
      : Promise.resolve({
          ok: true,
          json: async () => ({ id: "m1", name: "Homepage", type: "website", target: "https://example.com", frequencyMinutes: 30, config: {}, updatedAt: "2026-12-01T00:00:00.000Z" }),
        }),
  ) as unknown as typeof fetch;

  await act(async () => {
    render(<QueryClientProvider client={client}><EditMonitorPage params={params} /></QueryClientProvider>);
  });
  fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "Homepage EU" } });

  await act(async () => {
    answerPermissions({ ok: true, json: async () => ({ data: { userRole: "project_editor", canEdit: true, canDelete: true, canToggle: true } }) });
    // React Query tells the page about the answer on a timer.
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(screen.getByLabelText("Title")).toHaveValue("Homepage EU");
});

it.each([["false", "Absent"], ["true", "Present"]])("reads a keyword choice an older monitor stored as the text %s", async (stored, shown) => {
  const client = new QueryClient();
  client.setQueryData([...MONITOR_PERMISSIONS_KEY, "m1"], { userRole: "project_editor", canEdit: true, canDelete: true, canToggle: true });
  global.fetch = jest.fn(async (url: string) => ({
    ok: true,
    json: async () => url.endsWith("/permissions")
      ? { data: { userRole: "project_editor", canEdit: true, canDelete: true, canToggle: true } }
      : { id: "m1", name: "Homepage", type: "website", target: "https://example.com", frequencyMinutes: 30, config: { keywordInBody: "down", keywordInBodyShouldBePresent: stored }, updatedAt: "2026-12-01T00:00:00.000Z" },
  })) as unknown as typeof fetch;
  await act(async () => {
    render(<QueryClientProvider client={client}><EditMonitorPage params={Promise.resolve({ id: "m1" })} /></QueryClientProvider>);
  });
  await screen.findByLabelText("Title");
  const accordion = screen.queryByRole("button", { name: /advanced|validation|response/i });
  if (accordion?.getAttribute("aria-expanded") === "false") fireEvent.click(accordion);
  expect(await screen.findByText(shown, { selector: "[role=combobox] *" })).toBeInTheDocument();
});

it.each([
  ["the number 0 as a keyword", { type: "website", target: "https://example.com", config: { keywordInBody: 0 } }, () => screen.findByDisplayValue("0")],
  ["a port check stored as the text false as expecting an open port", { type: "port_check", target: "example.com", config: { port: 443, protocol: "tcp", expectClosed: "false" } }, () => screen.findByText(/open/i, { selector: "[role=combobox] *" })],
])("opens %s", async (_name, monitor, shown) => {
  const client = new QueryClient();
  client.setQueryData([...MONITOR_PERMISSIONS_KEY, "m1"], { userRole: "project_editor", canEdit: true, canDelete: true, canToggle: true });
  global.fetch = jest.fn(async (url: string) => ({
    ok: true,
    json: async () => url.endsWith("/permissions")
      ? { data: { userRole: "project_editor", canEdit: true, canDelete: true, canToggle: true } }
      : { id: "m1", name: "Check", frequencyMinutes: 30, updatedAt: "2026-12-01T00:00:00.000Z", ...monitor },
  })) as unknown as typeof fetch;
  await act(async () => {
    render(<QueryClientProvider client={client}><EditMonitorPage params={Promise.resolve({ id: "m1" })} /></QueryClientProvider>);
  });
  await screen.findByLabelText("Title");
  const accordion = screen.queryByRole("button", { name: /advanced|validation|response/i });
  if (accordion?.getAttribute("aria-expanded") === "false") fireEvent.click(accordion);
  expect(await shown()).toBeInTheDocument();
});

it("opens a monitor whose request body the API stored as JSON", async () => {
  const client = new QueryClient();
  client.setQueryData([...MONITOR_PERMISSIONS_KEY, "m1"], { userRole: "project_editor", canEdit: true, canDelete: true, canToggle: true });
  global.fetch = jest.fn(async (url: string) => ({
    ok: true,
    json: async () => url.endsWith("/permissions")
      ? { data: { userRole: "project_editor", canEdit: true, canDelete: true, canToggle: true } }
      : { id: "m1", name: "API", type: "http_request", target: "https://example.com", frequencyMinutes: 30, config: { method: "POST", body: { ping: true } }, updatedAt: "2026-12-01T00:00:00.000Z" },
  })) as unknown as typeof fetch;
  await act(async () => {
    render(<QueryClientProvider client={client}><EditMonitorPage params={Promise.resolve({ id: "m1" })} /></QueryClientProvider>);
  });
  expect(await screen.findByDisplayValue('{"ping":true}')).toBeInTheDocument();
});
