import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SpendingLimits } from "./spending-limits";

jest.mock("sonner", () => ({
  toast: { error: jest.fn(), success: jest.fn() },
}));

describe("SpendingLimits loading recovery", () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("prevents saving defaults after a failed load and supports retry", async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: false });
    global.fetch = fetchMock;
    render(<SpendingLimits />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Billing controls could not be loaded",
    );
    expect(
      screen.queryByRole("button", { name: "Save" }),
    ).not.toBeInTheDocument();

    fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      json: async () =>
        url.endsWith("/settings")
          ? {
              organizationId: "org_1", enableSpendingLimit: true,
              monthlySpendingLimitDollars: 25,
              notifyAt80Percent: true,
              notificationEmails: [],
            }
          : { organizationId: "org_1", spending: null },
    }));
    fireEvent.click(
      screen.getByRole("button", { name: "Retry billing controls" }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("spinbutton", {
          name: "Monthly overage cap in USD",
        }),
      ).toHaveValue(25),
    );
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    expect(fetchMock.mock.calls.every((call) => call.length === 1)).toBe(true);
  });
  it("preserves a soft cap and a 50-percent-only alert when saving", async () => {
    const onSaved = jest.fn();
    const settings = {
      organizationId: "org_1", enableSpendingLimit: true, monthlySpendingLimitDollars: 12.34,
      hardStopOnLimit: false, notifyAt50Percent: true,
      notifyAt80Percent: false, notifyAt90Percent: false, notifyAt100Percent: false,
      notificationEmails: [],
    };
    const fetchMock = jest.fn().mockImplementation(async (url: string) => ({
      ok: true, json: async () => url.endsWith("/settings") ? settings : { organizationId: "org_1", spending: null },
    }));
    global.fetch = fetchMock;
    render(<SpendingLimits organizationId="org_1" onSaved={onSaved} />);
    expect(await screen.findByRole("checkbox", { name: "50%" })).toBeChecked();
    expect(screen.getByRole("switch", { name: "Hard stop at the cap" })).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    const request = fetchMock.mock.calls.find((call) => call[1]?.method === "PATCH");
    expect(JSON.parse(request?.[1].body)).toEqual(settings);
  });

  it("rejects fractional cents and saves independently selected alert thresholds", async () => {
    const fetchMock = jest.fn().mockImplementation(async (url: string) => ({
      ok: true, json: async () => url.endsWith("/settings") ? {
        organizationId: "org_1", enableSpendingLimit: true, monthlySpendingLimitDollars: 10,
        hardStopOnLimit: true, notifyAt80Percent: true, notificationEmails: [],
      } : { organizationId: "org_1", spending: null },
    }));
    global.fetch = fetchMock;
    render(<SpendingLimits />);
    const input = await screen.findByRole("spinbutton");
    fireEvent.change(input, { target: { value: "10.001" } });
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(input, { target: { value: "10.01" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "50%" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "80%" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fetchMock.mock.calls.some((call) => call[1]?.method === "PATCH")).toBe(true));
    const request = fetchMock.mock.calls.find((call) => call[1]?.method === "PATCH");
    expect(JSON.parse(request?.[1].body)).toMatchObject({
      monthlySpendingLimitDollars: 10.01, notifyAt50Percent: true, notifyAt80Percent: false,
    });
  });

  it("keeps a pre-cap recipient list intact and blocks saving until it is trimmed", async () => {
    const saved = Array.from({ length: 12 }, (_, i) => `user${i}@example.com`);
    const fetchMock = jest.fn().mockImplementation(async (url: string) => ({
      ok: true,
      json: async () => url.endsWith("/settings")
        ? { organizationId: "org_1", enableSpendingLimit: false, notifyAt80Percent: true, notificationEmails: saved }
        : { organizationId: "org_1", spending: null },
    }));
    global.fetch = fetchMock;
    render(<SpendingLimits organizationId="org_1" />);
    expect(await screen.findByText(/Remove 2 recipient\(s\) to save/)).toBeInTheDocument();
    expect(screen.getByText("user11@example.com")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "About the monthly overage cap" }));
    expect(screen.getByText("No cap. All overage is billed.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(fetchMock.mock.calls.some((call) => call[1]?.method === "PATCH")).toBe(false);
  });

  it("prevents saving controls loaded for a different organization", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true, json: async () => ({ organizationId: "org_2", enableSpendingLimit: false }),
    });
    render(<SpendingLimits organizationId="org_1" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Billing controls could not be loaded");
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
  });

  it("discards spending from another organization on load and after save", async () => {
    const fetchMock = jest.fn().mockImplementation(async (url: string) => ({
      ok: true, json: async () => url.endsWith("/settings") ? {
        organizationId: "org_1", enableSpendingLimit: true,
        monthlySpendingLimitDollars: 10, hardStopOnLimit: true,
      } : { organizationId: "org_2", spending: {
        limitEnabled: true, currentDollars: 5, remainingDollars: 5,
      } },
    }));
    global.fetch = fetchMock;
    render(<SpendingLimits organizationId="org_1" />);
    await screen.findByRole("button", { name: "Save" });
    expect(screen.queryByText("Current: $5.00")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(screen.queryByText("Current: $5.00")).not.toBeInTheDocument();
    const request = fetchMock.mock.calls.find((call) => call[1]?.method === "PATCH");
    expect(JSON.parse(request?.[1].body)).toMatchObject({ organizationId: "org_1" });
  });

  it("clears the old remaining budget when the post-save usage refresh fails", async () => {
    const settings = {
      organizationId: "org_1", enableSpendingLimit: true,
      monthlySpendingLimitDollars: 10, hardStopOnLimit: true,
    };
    const fetchMock = jest.fn().mockImplementation(async (url: string) => ({
      ok: true, json: async () => url.endsWith("/settings") ? settings : {
        organizationId: "org_1", spending: {
          limitEnabled: true, currentDollars: 5, remainingDollars: 5,
        },
      },
    }));
    global.fetch = fetchMock;
    render(<SpendingLimits organizationId="org_1" />);
    await screen.findByText("Overage so far: $5.00. $5.00 left before the cap.");
    fetchMock.mockImplementation(async (url: string) => ({
      ok: url.endsWith("/settings"), json: async () => settings,
    }));
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "20" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByText("Overage so far: $5.00. $5.00 left before the cap.")).not.toBeInTheDocument());
  });

  it("keeps the plan default cap when saving alerts and can reset a custom cap", async () => {
    const planDefault = {
      organizationId: "org_1", enableSpendingLimit: false, monthlySpendingLimitDollars: null,
      hardStopOnLimit: false, notifyAt80Percent: true, notificationEmails: [],
      effectiveSpendingLimit: { source: "plan_default", enabled: true, limitCents: 7000, hardStop: true, planDefaultCents: 7000 },
    };
    const fetchMock = jest.fn().mockImplementation(async (url: string) => ({
      ok: true, json: async () => url.endsWith("/settings") ? planDefault : { organizationId: "org_1", spending: null },
    }));
    global.fetch = fetchMock;
    render(<SpendingLimits organizationId="org_1" />);
    expect(await screen.findByText("Plan default")).toBeInTheDocument();
    expect(screen.getByRole("spinbutton", { name: "Monthly overage cap in USD" })).toHaveValue(70);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fetchMock.mock.calls.some((call) => call[1]?.method === "PATCH")).toBe(true));
    const body = JSON.parse(fetchMock.mock.calls.find((call) => call[1]?.method === "PATCH")?.[1].body);
    expect(body).not.toHaveProperty("enableSpendingLimit");
    expect(body).not.toHaveProperty("monthlySpendingLimitDollars");
    expect(body).not.toHaveProperty("hardStopOnLimit");

    fetchMock.mockClear();
    fireEvent.change(screen.getByRole("spinbutton", { name: "Monthly overage cap in USD" }), { target: { value: "150" } });
    fireEvent.click(screen.getByRole("button", { name: "Use plan default ($70.00, hard stop)" }));
    await waitFor(() => expect(fetchMock.mock.calls.some((call) => call[1]?.method === "PATCH")).toBe(true));
    const reset = JSON.parse(fetchMock.mock.calls.find((call) => call[1]?.method === "PATCH")?.[1].body);
    expect(reset).toMatchObject({ resetSpendingLimitToPlanDefault: true });
    expect(reset).not.toHaveProperty("monthlySpendingLimitDollars");
  });

  it("resets a saved custom cap to the plan default without sending the custom amount", async () => {
    const saved = {
      organizationId: "org_1", enableSpendingLimit: true, monthlySpendingLimitDollars: 150,
      monthlySpendingLimitCents: 15000, hardStopOnLimit: false, notifyAt80Percent: true, notificationEmails: [],
      effectiveSpendingLimit: { source: "custom", enabled: true, limitCents: 15000, hardStop: false, planDefaultCents: 7000 },
    };
    const fetchMock = jest.fn().mockImplementation(async (url: string) => ({
      ok: true, json: async () => url.endsWith("/settings") ? saved : { organizationId: "org_1", spending: null },
    }));
    global.fetch = fetchMock;
    render(<SpendingLimits organizationId="org_1" />);
    expect(await screen.findByText("Custom")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use plan default ($70.00, hard stop)" }));
    await waitFor(() => expect(fetchMock.mock.calls.some((call) => call[1]?.method === "PATCH")).toBe(true));
    const body = JSON.parse(fetchMock.mock.calls.find((call) => call[1]?.method === "PATCH")?.[1].body);
    expect(body).toMatchObject({ resetSpendingLimitToPlanDefault: true });
    expect(body).not.toHaveProperty("monthlySpendingLimitDollars");
    expect(body).not.toHaveProperty("hardStopOnLimit");
  });

  it("keeps the cap read-only and out of the save payload for non-owners", async () => {
    const settings = {
      organizationId: "org_1", enableSpendingLimit: true, monthlySpendingLimitDollars: 12.34,
      hardStopOnLimit: false, notifyAt50Percent: true,
      notifyAt80Percent: false, notifyAt90Percent: false, notifyAt100Percent: false,
      notificationEmails: [],
    };
    const fetchMock = jest.fn().mockImplementation(async (url: string) => ({
      ok: true, json: async () => (url.endsWith("/settings") ? settings : { organizationId: "org_1", spending: null }),
    }));
    global.fetch = fetchMock;
    render(<SpendingLimits organizationId="org_1" canEditLimit={false} onSaved={jest.fn()} />);
    expect(await screen.findByRole("switch", { name: "Monthly overage cap" })).toBeDisabled();
    expect(screen.getByRole("spinbutton", { name: "Monthly overage cap in USD" })).toBeDisabled();
    expect(screen.getByText("Only the organization owner can change the cap. You can change alerts.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "About the hard stop" }));
    expect(screen.getByText("Usage keeps running and is billed at overage rates. Alerts still go out.")).toBeInTheDocument();
    expect(screen.getByText("HTTP, website, ping, port, heartbeat and MCP monitors keep running.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save alerts" }));
    await waitFor(() => expect(fetchMock.mock.calls.some((c) => c[1]?.method === "PATCH")).toBe(true));
    const body = JSON.parse(fetchMock.mock.calls.find((c) => c[1]?.method === "PATCH")![1].body);
    expect(body).not.toHaveProperty("enableSpendingLimit");
    expect(body).not.toHaveProperty("monthlySpendingLimitDollars");
    expect(body).not.toHaveProperty("hardStopOnLimit");
  });
});

describe("SpendingLimits help popovers", () => {
  const originalFetch = global.fetch;
  afterEach(() => { global.fetch = originalFetch; });

  it("keeps the explanations reachable from the info buttons", async () => {
    global.fetch = jest.fn(async (url: string) => ({
      ok: true,
      json: async () => String(url).endsWith("/settings")
        ? {
          id: "s1", organizationId: "org_1", monthlySpendingLimitCents: 7000, monthlySpendingLimitDollars: 70,
          enableSpendingLimit: true, hardStopOnLimit: true, notifyAt50Percent: false, notifyAt80Percent: true,
          notifyAt90Percent: true, notifyAt100Percent: true, notificationEmails: [],
        }
        : { organizationId: "org_1", spending: null },
    })) as unknown as typeof fetch;
    render(<SpendingLimits organizationId="org_1" />);
    const cases: [string, RegExp][] = [
      ["About overage cap and alerts", /choose who gets usage emails/],
      ["About the monthly overage cap", /Excludes your subscription fee and taxes/],
      ["About the hard stop", /MCP monitors keep running/],
      ["About usage alerts", /owners and admins always get alerts/],
    ];
    for (const [name, text] of cases) {
      fireEvent.click(await screen.findByRole("button", { name }));
      expect(await screen.findByText(text)).toBeInTheDocument();
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    }
  });
});
