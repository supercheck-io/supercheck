import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import type { FirstSteps } from "@/lib/first-run/types";
import { FirstStepsPanel, useVisibleFirstSteps } from "./first-steps-panel";

const push = jest.fn();
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ statusPageDomain: "example.test" }) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1" }));
jest.mock("@/actions/check-status-page-address", () => ({ checkStatusPageAddress: jest.fn(async () => ({ success: true, free: true })) }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
jest.mock("@/actions/first-status-page", () => ({ firstStatusPage: jest.fn() }));
jest.mock("@/actions/publish-status-page", () => ({ publishStatusPage: jest.fn() }));
const { firstStatusPage } = jest.requireMock("@/actions/first-status-page") as { firstStatusPage: jest.Mock };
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
      <FirstStepsPanel projectId={projectId} steps={visible} />
    </>
  ) : (
    <p>no steps</p>
  );
}
const renderPanel = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<Host />, { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
  return { ...view, client };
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
    onCall: { done: false, canSetUp: true },
    statusPage: { done: false },
  };
  firstStatusPage.mockResolvedValue({ success: true, id: "sp1", review: false });
  publishStatusPage.mockResolvedValue({ success: true });
});

describe("the panel", () => {
  it("shows four steps with the first one open, the watched site and Explore more", async () => {
    renderPanel();
    expect(await step("Send a test alert")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("0 of 4 done")).toBeInTheDocument();
    const site = screen.getByTestId("watched-site");
    expect(site).toHaveTextContent("Answered in 182 ms. Next check in 3 minutes.");
    expect(within(site).getByRole("img", { name: "Last 3 checks: 1 failed" })).toBeInTheDocument();
    expect(within(screen.getByTestId("explore-more")).getAllByRole("link")).toHaveLength(7);
  });

  it("shows how Supercheck works without a click", async () => {
    renderPanel();
    expect(within(await screen.findByRole("region", { name: "How Supercheck works" })).getAllByRole("listitem")).toHaveLength(5);
  });

  it("leaves out steps this person or this install does not have, and counts only the rest", async () => {
    delete steps.onCall;
    delete steps.team;
    renderPanel();
    expect(await screen.findByText("0 of 2 done")).toBeInTheDocument();
    expect(screen.queryByText("Set up on-call")).toBeNull();
  });
});

describe("whether it shows", () => {
  const done = () => {
    steps = { ...steps, alert: { ...steps.alert!, done: true }, team: { ...steps.team!, done: true }, onCall: { done: true, canSetUp: true }, statusPage: { done: true } };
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
    expect(await screen.findByRole("link", { name: "Add a notification channel" })).toHaveAttribute("href", "/notifications");
  });

  it("links to the members and on-call pages", async () => {
    renderPanel();
    const team = await open("Invite your team");
    expect(team).toHaveTextContent("You use 1 of 5 seats.");
    expect(within(team).getByRole("link", { name: "Invite people" })).toHaveAttribute("href", "/org-admin?tab=members");
    const onCall = await open("Set up on-call");
    expect(within(onCall).getByRole("link", { name: "Set up on-call" })).toHaveAttribute("href", "/on-call?setup=1");
    expect(onCall).toHaveTextContent("This is done once a test page was sent.");
  });

  it("tells someone who cannot make a schedule who can", async () => {
    steps.onCall = { done: false, canSetUp: false };
    renderPanel();
    const onCall = await open("Set up on-call");
    expect(onCall).toHaveTextContent("An organization owner or admin makes the schedule.");
    expect(within(onCall).queryByRole("link", { name: "Set up on-call" })).toBeNull();
  });

  it("publishes the page the server made for the first site", async () => {
    renderPanel();
    fireEvent.click(within(await open("Publish a status page")).getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(publishStatusPage).toHaveBeenCalledWith("sp1"));
    expect(firstStatusPage).toHaveBeenCalledWith("m1", "p1", undefined);
  });

  it("offers an address for the new page, and shows there that it was taken", async () => {
    steps.statusPage = { done: false, newAddress: "shop-example-status" };
    firstStatusPage.mockResolvedValueOnce({ success: false, field: "address", message: "This address is taken." });
    renderPanel();
    const body = await open("Publish a status page");
    const address = within(body).getByLabelText("Address");
    expect(address).toHaveValue("shop-example-status");
    fireEvent.click(within(body).getByRole("button", { name: "Publish" }));
    expect(await within(body).findByText("This address is taken.")).toBeInTheDocument();
    expect(publishStatusPage).not.toHaveBeenCalled();
    fireEvent.change(address, { target: { value: "shop" } });
    expect(within(body).queryByText("This address is taken.")).toBeNull();
    fireEvent.click(within(body).getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(publishStatusPage).toHaveBeenCalledWith("sp1"));
    expect(firstStatusPage).toHaveBeenLastCalledWith("m1", "p1", "shop");
  });

  it("keeps an address typed after the page was made but could not be published", async () => {
    steps.statusPage = { done: false, newAddress: "shop-example-status" };
    publishStatusPage.mockResolvedValueOnce({ success: false, message: "No access" });
    const { client } = renderPanel();
    const body = await open("Publish a status page");
    fireEvent.click(within(body).getByRole("button", { name: "Publish" }));
    await within(body).findByText("No access");
    fireEvent.change(within(body).getByLabelText("Address"), { target: { value: "shop" } });
    // The page exists by now, so the server offers no address for a new one.
    steps = { ...steps, statusPage: { done: false }, team: { done: true, used: 2, limit: 5 } };
    void client.refetchQueries();
    await screen.findByText("1 of 4 done");
    expect(within(body).getByLabelText("Address")).toHaveValue("shop");
    firstStatusPage.mockResolvedValue({ success: true, id: "sp1", review: true });
    fireEvent.click(within(body).getByRole("button", { name: "Publish" }));
    expect(await within(body).findByRole("link", { name: "Review the page" })).toBeInTheDocument();
    expect(firstStatusPage).toHaveBeenLastCalledWith("m1", "p1", "shop");
    expect(publishStatusPage).toHaveBeenCalledTimes(1);
  });

  it("keeps a typed address while another step is open", async () => {
    steps.statusPage = { done: false, newAddress: "shop-example-status" };
    renderPanel();
    fireEvent.change(within(await open("Publish a status page")).getByLabelText("Address"), { target: { value: "shop" } });
    await open("Invite your team");
    expect(screen.queryByLabelText("Address")).toBeNull();
    expect(within(await open("Publish a status page")).getByLabelText("Address")).toHaveValue("shop");
  });

  it("previews without publishing", async () => {
    renderPanel();
    fireEvent.click(within(await open("Publish a status page")).getByRole("button", { name: "Preview" }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/status-pages/sp1/public"));
    expect(publishStatusPage).not.toHaveBeenCalled();
  });

  it("never publishes a draft someone has to look at first", async () => {
    firstStatusPage.mockResolvedValue({ success: true, id: "sp9", review: true });
    renderPanel();
    fireEvent.click(within(await open("Publish a status page")).getByRole("button", { name: "Publish" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This project already has a draft page.");
    expect(screen.getByRole("link", { name: "Review the page" })).toHaveAttribute("href", "/status-pages/sp9");
    expect(publishStatusPage).not.toHaveBeenCalled();
  });

  it.each([
    ["the page can't be made", () => firstStatusPage.mockResolvedValue({ success: false, message: "Plan limit reached" }), "Plan limit reached"],
    ["the page can't be published", () => publishStatusPage.mockResolvedValue({ success: false, message: "No access" }), "No access"],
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
    steps.statusPage = { done: true };
    renderPanel();
    expect(await open("Publish a status page")).toHaveTextContent("Your status page is public.");
  });
});
