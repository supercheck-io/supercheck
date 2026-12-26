import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import type { FirstSteps } from "@/lib/first-run/types";
import { FirstStepsPanel, firstStepsSummary, useVisibleFirstSteps } from "./first-steps-panel";

const push = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
jest.mock("@/actions/create-component", () => ({ createComponent: jest.fn() }));
jest.mock("@/actions/create-status-page", () => ({ createStatusPage: jest.fn() }));
jest.mock("@/actions/get-components", () => ({ getComponents: jest.fn() }));
jest.mock("@/actions/publish-status-page", () => ({ publishStatusPage: jest.fn() }));
const { createComponent } = jest.requireMock("@/actions/create-component") as { createComponent: jest.Mock };
const { createStatusPage } = jest.requireMock("@/actions/create-status-page") as { createStatusPage: jest.Mock };
const { getComponents } = jest.requireMock("@/actions/get-components") as { getComponents: jest.Mock };
const { publishStatusPage } = jest.requireMock("@/actions/publish-status-page") as { publishStatusPage: jest.Mock };

let steps: FirstSteps;
let testAnswer: { status: number; body: unknown };
const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
  const { status, body } = init?.method === "POST" ? testAnswer : { status: 200, body: steps };
  return { ok: status < 400, status, json: async () => body, url };
});

function Host({ projectId = "p1" }: { projectId?: string }) {
  const visible = useVisibleFirstSteps(projectId);
  if (visible === undefined) return <p>loading</p>;
  return visible ? (
    <>
      <p data-testid="summary">{firstStepsSummary(visible)}</p>
      <FirstStepsPanel projectId={projectId} steps={visible} />
    </>
  ) : (
    <p>no steps</p>
  );
}
const renderPanel = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<Host />, { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
};
const step = (name: string) => screen.findByRole("button", { name: new RegExp(name) });
const open = async (name: string) => {
  const trigger = await step(name);
  if (trigger.getAttribute("aria-expanded") !== "true") fireEvent.click(trigger);
  return screen.findByRole("region", { name: new RegExp(name) });
};

beforeEach(() => {
  jest.clearAllMocks();
  global.fetch = fetchMock as unknown as typeof fetch;
  testAnswer = { status: 200, body: { ok: true, success: true } };
  steps = {
    visible: true,
    canStart: false,
    monitor: { id: "m1", name: "harborgoods.example website", target: "https://harborgoods.example/", status: "up", responseTimeMs: 182, nextCheckAt: new Date(Date.now() + 3 * 60_000).toISOString(), recent: [true, false, true] },
    alert: { done: false, channelId: "c1", address: "priya@harborgoods.example" },
    team: { done: false, used: 1, limit: 5 },
    onCall: { done: false },
    statusPage: { done: false, draftId: null },
  };
  createStatusPage.mockResolvedValue({ success: true, statusPage: { id: "sp1" } });
  getComponents.mockResolvedValue({ success: true, components: [] });
  createComponent.mockResolvedValue({ success: true });
  publishStatusPage.mockResolvedValue({ success: true });
});

describe("the panel", () => {
  it("shows four steps with the first one open, the watched site and Explore more", async () => {
    renderPanel();
    expect(await step("Send a test alert")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("0 of 4 done")).toBeInTheDocument();
    expect(screen.getByTestId("summary")).toHaveTextContent("harborgoods.example is being watched. Four steps make it useful for your whole team.");
    const site = screen.getByTestId("watched-site");
    expect(site).toHaveTextContent("Answered in 182 ms. Next check in 3 minutes.");
    expect(within(site).getByRole("img", { name: "Last 3 checks: 1 failed" })).toBeInTheDocument();
    expect(within(screen.getByTestId("explore-more")).getAllByRole("link")).toHaveLength(7);
  });

  it("opens the picture again", async () => {
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "See the picture" }));
    expect(within(screen.getByRole("dialog")).getByTestId("how-it-works")).toBeInTheDocument();
  });

  it("leaves out steps this person or this install does not have, and counts only the rest", async () => {
    delete steps.onCall;
    delete steps.team;
    renderPanel();
    expect(await screen.findByText("0 of 2 done")).toBeInTheDocument();
    expect(screen.queryByText("Set up on-call")).toBeNull();
    expect(screen.getByTestId("summary")).toHaveTextContent("Two steps make it useful");
  });

  it("offers the first form, or the full one, when nothing is watched", async () => {
    steps = { ...steps, monitor: null, canStart: true };
    const first = renderPanel();
    expect(await screen.findByRole("link", { name: "Add a website" })).toHaveAttribute("href", "/setup");
    first.unmount();
    steps = { ...steps, canStart: false };
    renderPanel();
    expect(await screen.findByRole("link", { name: "Add a website" })).toHaveAttribute("href", "/monitors/create?type=website");
  });
});

describe("whether it shows", () => {
  const done = () => {
    steps = { ...steps, alert: { ...steps.alert!, done: true }, team: { ...steps.team!, done: true }, onCall: { done: true }, statusPage: { done: true, draftId: null } };
  };

  it("is gone for a project without steps, one that finished them before, and after a failed read", async () => {
    steps.visible = false;
    renderPanel().unmount();
    steps.visible = true;
    done();
    const second = renderPanel();
    expect(await screen.findByText("no steps")).toBeInTheDocument();
    second.unmount();
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => steps, url: "" });
    renderPanel();
    expect(await screen.findByText("no steps")).toBeInTheDocument();
  });

  it("stays after the last step is done, until the page is left", async () => {
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Send test alert" }));
    done();
    expect(await screen.findByText("4 of 4 done")).toBeInTheDocument();
    expect(screen.getByTestId("summary")).toHaveTextContent("Everything is set up.");
  });
});

describe("the steps", () => {
  it("sends a test alert to the first monitor's address, says so, and ticks", async () => {
    renderPanel();
    const alert = await open("Send a test alert");
    expect(alert).toHaveTextContent("It goes to priya@harborgoods.example.");
    fireEvent.click(within(alert).getByRole("button", { name: "Send test alert" }));
    steps = { ...steps, alert: { ...steps.alert!, done: true } };
    expect(await screen.findByText("Sent to priya@harborgoods.example just now.")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/notification-providers/c1/test", expect.objectContaining({ method: "POST" }));
    expect(await step("Send a test alert \\(done\\)")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("1 of 4 done")).toBeInTheDocument();
    expect(within(alert).getByRole("link", { name: "Change address" })).toHaveAttribute("href", "/notifications");
  });

  it("shows why a test alert was not sent, and does not tick", async () => {
    testAnswer = { status: 400, body: { error: "Verify this address first" } };
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Send test alert" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Verify this address first");
    expect(screen.queryByText(/just now/)).toBeNull();
    expect(screen.getByRole("link", { name: "Change address" })).toBeInTheDocument();
  });

  it("asks for an alert channel when there is none", async () => {
    steps.alert = { done: false, channelId: null, address: null };
    renderPanel();
    expect(await screen.findByRole("link", { name: "Add an alert channel" })).toHaveAttribute("href", "/notifications");
  });

  it("links to the members and on-call pages", async () => {
    renderPanel();
    const team = await open("Invite your team");
    expect(team).toHaveTextContent("You use 1 of 5 seats.");
    expect(within(team).getByRole("link", { name: "Invite people" })).toHaveAttribute("href", "/org-admin?tab=members");
    const onCall = await open("Set up on-call");
    expect(within(onCall).getByRole("link", { name: "Set up on-call" })).toHaveAttribute("href", "/on-call");
  });

  it("publishes a page with the first site on it", async () => {
    renderPanel();
    const page = await open("Publish a status page");
    fireEvent.click(within(page).getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(publishStatusPage).toHaveBeenCalledWith("sp1"));
    expect(createStatusPage).toHaveBeenCalledWith({ name: "harborgoods.example status" }, "p1");
    expect(createComponent).toHaveBeenCalledWith(expect.objectContaining({ statusPageId: "sp1", monitorIds: ["m1"], showcase: true }));
  });

  it("previews without publishing, and uses the same draft and component again", async () => {
    steps.statusPage = { done: false, draftId: "sp9" };
    getComponents.mockResolvedValue({ success: true, components: [{ id: "x", monitorIds: ["m1"] }] });
    renderPanel();
    fireEvent.click(within(await open("Publish a status page")).getByRole("button", { name: "Preview" }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/status-pages/sp9/public"));
    for (const action of [createStatusPage, createComponent, publishStatusPage]) expect(action).not.toHaveBeenCalled();
  });

  it.each([[["m1"], ["m2"]], [["m1"], []], [["m1", "m2"]]])("never publishes a draft that shows more than the site (%j)", async (...linked) => {
    steps.statusPage = { done: false, draftId: "sp9" };
    getComponents.mockResolvedValue({ success: true, components: linked.map((monitorIds, i) => ({ id: `c${i}`, monitorIds })) });
    renderPanel();
    fireEvent.click(within(await open("Publish a status page")).getByRole("button", { name: "Publish" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Your draft page shows more than this site.");
    expect(screen.getByRole("link", { name: "Review the page" })).toHaveAttribute("href", "/status-pages/sp9");
    for (const action of [createStatusPage, createComponent, publishStatusPage]) expect(action).not.toHaveBeenCalled();
  });

  it.each([
    ["the page can't be made", () => createStatusPage.mockResolvedValue({ success: false, message: "Plan limit reached" }), "Plan limit reached"],
    ["the site can't be added", () => createComponent.mockResolvedValue({ success: false, message: "No access" }), "No access"],
    ["the action throws", () => publishStatusPage.mockRejectedValue(new Error("offline")), "Something went wrong. Try again."],
  ])("says so when %s", async (_name, arrange, message) => {
    arrange();
    renderPanel();
    fireEvent.click(within(await open("Publish a status page")).getByRole("button", { name: "Publish" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
  });

  it("sends someone without a site, or with a public page, to the status pages", async () => {
    steps = { ...steps, monitor: null };
    const first = renderPanel();
    expect(within(await open("Publish a status page")).getByRole("link", { name: "Create a status page" })).toHaveAttribute("href", "/status-pages");
    first.unmount();
    steps.statusPage = { done: true, draftId: null };
    renderPanel();
    expect(await open("Publish a status page")).toHaveTextContent("Your status page is public.");
  });
});
