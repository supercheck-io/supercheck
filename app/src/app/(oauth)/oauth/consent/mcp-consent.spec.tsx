import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { McpConsent, type McpConsentProject } from "./mcp-consent";

const projects: McpConsentProject[] = [
  { id: "p-1", name: "Alpha", organizationName: "Org", isDefault: false },
  { id: "p-2", name: "Default Project", organizationName: "Org", isDefault: true },
];
type ClientProp = React.ComponentProps<typeof McpConsent>["client"];
const unverified: ClientProp = { name: "My Agent", verifiedHost: null, redirectHost: "127.0.0.1:8765" };
// Authorize offers every optional scope; offline_access is never a box.
const OFFERED = ["mcp:read", "offline_access", "mcp:incidents:write", "mcp:sre"];
const fetchMock = jest.fn();
const navigate = jest.fn();

beforeEach(() => {
  fetchMock.mockReset();
  navigate.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
});

function setup(client: ClientProp = unverified, list = projects) {
  render(
    <McpConsent offeredScopes={OFFERED} oauthQuery="client_id=c&sig=s&exp=1" userEmail="me@example.com" projects={list} client={client} navigate={navigate} />,
  );
}
const reply = (status: number, body: unknown) =>
  fetchMock.mockResolvedValue({ ok: status >= 200 && status < 300, status, json: async () => body });

const mockConfig = { isCloudHosted: true, isFetched: true, error: null as Error | null };
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => mockConfig }));
describe("McpConsent", () => {
  beforeEach(() => { mockConfig.isCloudHosted = true; });
  it("shows the terms and privacy line on cloud only", () => {
    mockConfig.isCloudHosted = true;
    const { unmount } = render(<McpConsent offeredScopes={OFFERED} oauthQuery="q" userEmail="me@example.com" projects={projects} client={unverified} navigate={navigate} />);
    expect(screen.getByRole("link", { name: /privacy policy/i })).toBeInTheDocument();
    unmount();
    mockConfig.isCloudHosted = false;
    render(<McpConsent offeredScopes={OFFERED} oauthQuery="q" userEmail="me@example.com" projects={projects} client={unverified} navigate={navigate} />);
    expect(screen.queryByRole("link", { name: /privacy policy/i })).not.toBeInTheDocument();
    mockConfig.isCloudHosted = true;
  });

  it("says what the app can and cannot do", () => {
    setup();
    expect(screen.getByRole("heading", { name: /connect my agent/i })).toBeInTheDocument();
    expect(screen.getByText(/tests, runs, monitors, incidents, investigations and more/i)).toBeInTheDocument();
    expect(screen.getByText(/cannot run tests or read secrets/i)).toBeInTheDocument();
    expect(screen.getByText(/signed in as me@example.com/i)).toBeInTheDocument();
    expect(screen.getByText(/127\.0\.0\.1:8765/)).toBeInTheDocument();
  });

  it("shows every permission even when the app asked only to read: read locked on, the others unticked", () => {
    setup();
    const read = screen.getByRole("checkbox", { name: /^read/i });
    expect(read).toBeChecked();
    expect(read).toBeDisabled();
    expect(screen.getByText("Always on")).toBeInTheDocument();
    for (const name of [/manage incidents/i, /ai sre/i]) {
      const box = screen.getByRole("checkbox", { name });
      expect(box).not.toBeChecked();
      expect(box).toBeEnabled();
    }
    // The description is tied to the box, so a screen reader hears what it allows; credits are said in words.
    expect(screen.getByRole("checkbox", { name: /ai sre/i })).toHaveAccessibleDescription(/uses ai credits/i);
    expect(screen.getAllByRole("checkbox")).toHaveLength(3);
  });

  it("lists the tools each permission unlocks, grouped by permission", () => {
    setup();
    expect(screen.getByText("26 tools")).toBeInTheDocument();
    expect(screen.getByText("11 tools")).toBeInTheDocument();
    fireEvent.click(screen.getByText("3 tools"));
    const sre = screen.getByRole("list", { name: "AI SRE tools" });
    expect(sre).toHaveTextContent(/triage_incident.*investigate_incident.*generate_incident_brief/);
    expect(screen.getByRole("list", { name: "Manage incidents tools" })).toHaveTextContent(/resolve_incident/);
    expect(screen.getByRole("list", { name: "Read tools" })).toHaveTextContent(/get_context/);
  });

  it("approves exactly the ticked permissions, and drops one that is unticked again", async () => {
    reply(200, { url: "http://127.0.0.1:8765/callback?code=abc" });
    setup();
    fireEvent.click(screen.getByRole("checkbox", { name: /ai sre/i }));
    fireEvent.click(screen.getByRole("checkbox", { name: /manage incidents/i }));
    fireEvent.click(screen.getByRole("checkbox", { name: /manage incidents/i }));
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(navigate).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).scopes).toEqual(["mcp:read", "mcp:sre"]);
  });

  it("clicking the locked read box changes nothing", async () => {
    reply(200, { url: "http://127.0.0.1:8765/callback?code=abc" });
    setup();
    fireEvent.click(screen.getByRole("checkbox", { name: /^read/i }));
    expect(screen.getByRole("checkbox", { name: /^read/i })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(navigate).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).scopes).toEqual(["mcp:read"]);
  });

  it("starts from the chosen project's current grant and follows the project picker", () => {
    render(<McpConsent offeredScopes={OFFERED} oauthQuery="q" userEmail="me@example.com" projects={projects} client={unverified} navigate={navigate}
      grantedScopesByProject={{ "p-2": ["mcp:read", "mcp:sre", "offline_access"] }} />);
    expect(screen.getByRole("checkbox", { name: /ai sre/i })).toBeChecked();
    expect(screen.getByText(/already connected to this project\. Approving replaces its permissions/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: /alpha/i }));
    expect(screen.getByRole("checkbox", { name: /ai sre/i })).not.toBeChecked();
    expect(screen.queryByText(/already connected to this project/i)).toBeNull();
  });

  it("cannot tick a permission the request does not offer, and says why", () => {
    render(<McpConsent offeredScopes={["mcp:read"]} oauthQuery="q" userEmail="me@example.com" projects={projects} client={unverified} navigate={navigate}
      grantedScopesByProject={{ "p-2": ["mcp:read", "mcp:sre"] }} />);
    const sre = screen.getByRole("checkbox", { name: /ai sre/i });
    expect(sre).toBeDisabled();
    expect(sre).not.toBeChecked();
    expect(sre).toHaveAccessibleDescription(/request does not include it/i);
  });

  it("locks every box while a decision is in flight", () => {
    fetchMock.mockReturnValue(new Promise(() => undefined));
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    for (const box of screen.getAllByRole("checkbox")) expect(box).toBeDisabled();
  });

  it("warns about an app that registered itself, and names the publisher of a verified one", () => {
    setup(unverified);
    expect(screen.getByText(/unverified app/i)).toBeInTheDocument();
    // The warning is not in the scrolling region, and only errors use role=alert.
    expect(screen.getByText(/unverified app/i).closest(".overflow-y-auto")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows the publisher host for a metadata-document client", () => {
    setup({ name: "Agent Co", verifiedHost: "agent.example.com", clientIdUrl: "https://agent.example.com/client.json", redirectHost: "agent.example.com" });
    expect(screen.getByText("agent.example.com", { selector: "span.font-medium" })).toBeInTheDocument();
    // The whole identifier, not just a host a user might trust (raw.githubusercontent.com, gist, vercel.app).
    expect(screen.getByText("https://agent.example.com/client.json")).toBeInTheDocument();
    expect(screen.queryByText(/unverified app/i)).not.toBeInTheDocument();
  });

  it("links to Connected apps by name, not by raw path", () => {
    setup({ name: "Agent Co", verifiedHost: "agent.example.com", clientIdUrl: "https://agent.example.com/client.json", redirectHost: "agent.example.com" });
    expect(screen.getByRole("link", { name: "Connected apps" })).toHaveAttribute("href", "/connected-apps");
  });

  it("renders a hostile app name as text, never as markup", () => {
    setup({ name: "<img src=x onerror=alert(1)>", verifiedHost: null, redirectHost: null });
    expect(document.querySelector("img")).toBeNull();
    expect(screen.getByRole("heading", { name: /<img src=x onerror=alert\(1\)>/ })).toBeInTheDocument();
  });

  it("names a shared organization once in the legend instead of on every row", () => {
    setup();
    expect(screen.getByText(/^Project/, { selector: "legend" })).toHaveTextContent("Project · Org");
    expect(screen.queryAllByText("Org")).toHaveLength(0);
  });

  it("shows each project's organization on its row when they differ", () => {
    setup(unverified, [
      { id: "p-1", name: "Alpha", organizationName: "Org A", isDefault: true },
      { id: "p-2", name: "Beta", organizationName: "Org B", isDefault: false },
    ]);
    expect(screen.getByText(/^Project/, { selector: "legend" })).not.toHaveTextContent("·");
    expect(screen.getByText("Org A")).toBeInTheDocument();
    expect(screen.getByText("Org B")).toBeInTheDocument();
  });

  it("shows the organization in the legend for a single project, and nothing when it is blank", () => {
    const one = render(<McpConsent offeredScopes={OFFERED} oauthQuery="q" userEmail="a@b.c" projects={[projects[0]]} client={unverified} navigate={navigate} />);
    expect(screen.getByText(/^Project/, { selector: "legend" })).toHaveTextContent("Project · Org");
    one.unmount();
    setup(unverified, [{ id: "p-9", name: "Solo", organizationName: "", isDefault: true }]);
    expect(screen.getByText(/^Project/, { selector: "legend" })).not.toHaveTextContent("·");
  });

  it("shows a failed approval next to the buttons, outside the scrolling content", async () => {
    reply(403, { error: "forbidden" });
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect((await screen.findByRole("alert")).closest(".overflow-y-auto")).toBeNull();
  });

  it("keeps many projects in a scrolling list and Approve outside it", () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ id: `p-${i}`, name: `Project ${i}`, organizationName: "Org", isDefault: i === 0 }));
    setup(unverified, many);
    const list = screen.getByRole("radiogroup");
    expect(list).toHaveClass("overflow-y-auto");
    // Approve, Deny and the error stay outside every scrolling region.
    expect(screen.getByRole("button", { name: "Approve" }).closest(".overflow-y-auto")).toBeNull();
  });

  it("lists the preselected project first so it is visible without scrolling", () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ id: `p-${i}`, name: `Project ${i}`, organizationName: "Org", isDefault: i === 15 }));
    setup(unverified, many);
    const radios = screen.getAllByRole("radio");
    expect(radios[0]).toHaveAccessibleName(/Project 15/);
    expect(radios[0]).toBeChecked();
  });

  it("preselects the project the user is working in over the default one", () => {
    render(
      <McpConsent offeredScopes={OFFERED} oauthQuery="client_id=c&sig=s&exp=1" userEmail="me@example.com" projects={projects} activeProjectId="p-1" client={unverified} navigate={navigate} />,
    );
    expect(screen.getByRole("radio", { name: /alpha/i })).toBeChecked();
  });

  it("falls back to the default project when the active one is not connectable", () => {
    render(
      <McpConsent offeredScopes={OFFERED} oauthQuery="client_id=c&sig=s&exp=1" userEmail="me@example.com" projects={projects} activeProjectId="p-gone" client={unverified} navigate={navigate} />,
    );
    expect(screen.getByRole("radio", { name: /default project/i })).toBeChecked();
  });

  it("preselects the default project and approves the chosen one", async () => {
    reply(200, { url: "http://127.0.0.1:8765/callback?code=abc" });
    setup();
    expect(screen.getByRole("radio", { name: /default project/i })).toBeChecked();

    fireEvent.click(screen.getByRole("radio", { name: /alpha/i }));
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("http://127.0.0.1:8765/callback?code=abc"));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/oauth/mcp/consent");
    expect(JSON.parse(init.body)).toEqual({ accept: true, oauth_query: "client_id=c&sig=s&exp=1", projectId: "p-1", scopes: ["mcp:read"] });
  });

  it("denies without sending a project", async () => {
    reply(200, { url: "http://127.0.0.1:8765/callback?error=access_denied" });
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    await waitFor(() => expect(navigate).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ accept: false, oauth_query: "client_id=c&sig=s&exp=1" });
  });

  it.each([
    ["forbidden", /no longer have access/i],
    ["impersonation_not_allowed", /impersonating/i],
    ["consent_failed", /expired or was already used/i],
    ["invalid_scope", /cannot be granted/i],
    ["something_new", /something went wrong/i],
  ])("explains %s and lets the user try again", async (error, message) => {
    reply(error === "forbidden" ? 403 : 400, { error });
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
  });

  it("recovers from a network failure", async () => {
    fetchMock.mockRejectedValue(new Error("offline"));
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/network error/i);
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
  });

  it("does not send twice while a decision is in flight", async () => {
    let resolve: (v: unknown) => void = () => undefined;
    fetchMock.mockReturnValue(new Promise((r) => { resolve = r; }));
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(screen.getByRole("button", { name: /connecting/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Deny" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /connecting/i }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolve({ ok: true, status: 200, json: async () => ({ url: "http://127.0.0.1:8765/callback?code=abc" }) });
    await waitFor(() => expect(navigate).toHaveBeenCalled());
  });
});
