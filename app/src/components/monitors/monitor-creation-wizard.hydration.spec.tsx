import { act, render, screen, waitFor } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { hydrateRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MonitorCreationWizard } from "./monitor-creation-wizard";

jest.mock("./location-config-section", () => ({ LocationConfigSection: () => null }));
jest.mock("@/components/shared/test-selector", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/alerts/alert-settings", () => ({ AlertSettings: () => null }));
let mockParams = new URLSearchParams("type=http_request");
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  useSearchParams: () => mockParams,
}));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ currentProject: { id: "p1", userRole: "project_editor" } }) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxMonitorNotificationChannels: 5 }) }));
jest.mock("@/hooks/use-tests", () => ({ useTest: () => ({ data: undefined }) }));

const locations = { locations: [{ code: "eu" }, { code: "us" }], hasRestrictions: false };
const ui = (client: QueryClient) => (
  <QueryClientProvider client={client}>
    <MonitorCreationWizard />
  </QueryClientProvider>
);

beforeEach(() => {
  // The tags and the notification channels are plain arrays; every other call here is the locations API.
  global.fetch = jest.fn(async (url: RequestInfo | URL) => {
    const body = /^\/api\/(tags|notification-providers)/.test(String(url)) ? [] : { success: true, data: locations };
    return { ok: true, status: 200, json: async () => body } as Response;
  }) as unknown as typeof fetch;
});
afterEach(() => sessionStorage.clear());

it("hydrates without a mismatch when the browser has a saved draft and saved locations", async () => {
  // The server has neither, so it renders the loader, not a form it cannot fill.
  const html = renderToString(ui(new QueryClient()));
  expect(html).toContain("Loading monitor wizard...");

  // The browser restores two locations (the next step becomes Location Settings) and a draft.
  const browserClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  browserClient.setQueryData(["locations", "available", "current"], locations);
  sessionStorage.setItem("monitor-draft-data:p1", JSON.stringify({ type: "http_request", name: "Draft monitor" }));
  const container = document.createElement("div");
  container.innerHTML = html;
  document.body.appendChild(container);
  const onRecoverableError = jest.fn();
  let root: ReturnType<typeof hydrateRoot> | undefined;
  await act(async () => {
    root = hydrateRoot(container, ui(browserClient), { onRecoverableError });
  });

  expect(onRecoverableError).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Next: location settings");
  act(() => root?.unmount());
  container.remove();
});

it.each([
  ["a heartbeat, which has no location", "heartbeat", ["eu", "us"]],
  ["a server with one location", "http_request", ["eu"]],
])("ends at Create monitor for %s", async (_name, type, codes) => {
  mockParams = new URLSearchParams({ type });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["locations", "available", "current"], { locations: codes.map((code) => ({ code })), hasRestrictions: false });
  render(ui(client));
  await waitFor(() => expect(screen.getByRole("button", { name: "Create monitor" })).toBeInTheDocument());
  expect(screen.queryByRole("button", { name: /^Next:/ })).toBeNull();
});
