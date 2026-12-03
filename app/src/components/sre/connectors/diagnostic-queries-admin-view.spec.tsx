import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { useState } from "react";
import { toast } from "sonner";
import {
  createSreDiagnosticQuery,
  disableSreDiagnosticQuery,
} from "@/actions/sre-diagnostic-queries";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { DiagnosticQueriesAdminView } from "./diagnostic-queries-admin-view";

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warning: jest.fn() },
}));

jest.mock("@/actions/sre-diagnostic-queries", () => ({
  createSreDiagnosticQuery: jest.fn(),
  disableSreDiagnosticQuery: jest.fn(),
}));

describe("DiagnosticQueriesAdminView", () => {
  it("renders and filters diagnostic queries", () => {
    render(
      <DiagnosticQueriesAdminView
        loadError={null}
        setupOptions={{
          connectors: [
            {
              id: "c1",
              name: "Prometheus",
              type: "prometheus",
              status: "valid",
            },
          ],
        }}
        initialQueries={[
          {
            id: "q1",
            connectorId: "c1",
            connectorName: "Prometheus",
            connectorType: "prometheus",
            name: "Latency by route",
            queryType: "promql",
            template: "sum(rate(http_requests_total[5m]))",
            parameterSchema: {},
            allowlist: { metrics: ["http_requests_total"] },
            maxRows: 100,
            maxBytes: 1048576,
            maxSeconds: 10,
            status: "active",
            createdAt: new Date("2026-06-24T10:00:00Z"),
            updatedAt: new Date("2026-06-24T10:00:00Z"),
          },
        ]}
      />,
    );

    expect(screen.getByText("Latency by route")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Search saved queries"), {
      target: { value: "postgres" },
    });

    expect(screen.queryByText("Latency by route")).not.toBeInTheDocument();
  });

  it("scrolls the saved queries table inside its container", async () => {
    render(
      <DiagnosticQueriesAdminView
        loadError={null}
        setupOptions={{
          connectors: [
            {
              id: "c1",
              name: "Prometheus",
              type: "prometheus",
              status: "valid",
            },
          ],
        }}
        initialQueries={[
          {
            id: "q1",
            connectorId: "c1",
            connectorName: "Prometheus",
            connectorType: "prometheus",
            name: "Latency by route",
            queryType: "promql",
            template: "up",
            parameterSchema: {},
            allowlist: { metrics: ["up"] },
            maxRows: 100,
            maxBytes: 1048576,
            maxSeconds: 10,
            status: "active",
            createdAt: new Date("2026-06-24T10:00:00Z"),
            updatedAt: new Date("2026-06-24T10:00:00Z"),
          },
        ]}
      />,
    );

    const scroller = (await screen.findByRole("table")).closest(".min-w-0");

    expect(scroller).toHaveClass("overflow-x-auto", "max-w-full");
  });

  it("keeps a disabled query disabled after its section closes and reopens", async () => {
    const query = {
      id: "q1",
      connectorId: "c1",
      connectorName: "Prometheus",
      connectorType: "prometheus" as const,
      name: "Latency by route",
      queryType: "promql" as const,
      template: "up",
      parameterSchema: {},
      allowlist: { metrics: ["up"] },
      maxRows: 100,
      maxBytes: 1048576,
      maxSeconds: 10,
      status: "active" as const,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const disabled = { ...query, status: "disabled" as const };
    jest
      .mocked(disableSreDiagnosticQuery)
      .mockResolvedValue({
        success: true,
        query: disabled,
        message: "Saved query disabled",
      });
    const changed = jest.fn();
    function Section() {
      const [queries, setQueries] = useState([query] as Array<
        typeof query | typeof disabled
      >);
      return (
        <Collapsible defaultOpen>
          <CollapsibleTrigger>Saved queries</CollapsibleTrigger>
          <CollapsibleContent>
            <DiagnosticQueriesAdminView
              initialQueries={queries}
              setupOptions={{
                connectors: [
                  {
                    id: "c1",
                    name: "Prometheus",
                    type: "prometheus",
                    status: "valid",
                  },
                ],
              }}
              loadError={null}
              onSetupChanged={() => {
                changed();
                setQueries([disabled]);
              }}
            />
          </CollapsibleContent>
        </Collapsible>
      );
    }
    render(<Section />);
    fireEvent.keyDown(
      screen.getByRole("button", { name: "Open actions for Latency by route" }),
      { key: "Enter" },
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Disable" }));
    fireEvent.click(screen.getByRole("button", { name: "Disable query" }));
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Saved queries" }));
    expect(screen.queryByText("Latency by route")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Saved queries" }));
    expect(await screen.findByText("disabled")).toBeInTheDocument();
    fireEvent.keyDown(
      screen.getByRole("button", { name: "Open actions for Latency by route" }),
      { key: "Enter" },
    );
    expect(
      await screen.findByRole("menuitem", { name: "Disable" }),
    ).toHaveAttribute("data-disabled");
  });

  it("applies connector-specific diagnostic adapter recipes", () => {
    render(
      <DiagnosticQueriesAdminView
        loadError={null}
        setupOptions={{
          connectors: [
            {
              id: "c1",
              name: "Prometheus",
              type: "prometheus",
              status: "valid",
            },
          ],
        }}
        initialQueries={[]}
      />,
    );

    fireEvent.click(screen.getAllByRole("button", { name: /add query/i })[0]);

    expect(screen.getByText("Query templates")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: /Prometheus HTTP 5xx rate/i }),
    );

    expect(
      screen.getByDisplayValue("Prometheus HTTP 5xx rate"),
    ).toBeInTheDocument();
    expect(
      screen.getByDisplayValue(
        'sum(rate(http_requests_total{service="$service",status=~"5.."}[$window]))',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByDisplayValue(
        (value) => value.includes('"window"') && value.includes('"15m"'),
      ),
    ).toBeInTheDocument();
  });

  it("does not offer disabled connectors for new recipes", () => {
    render(
      <DiagnosticQueriesAdminView
        loadError={null}
        setupOptions={{
          connectors: [
            {
              id: "c1",
              name: "Disabled Prometheus",
              type: "prometheus",
              status: "disabled",
            },
          ],
        }}
        initialQueries={[]}
      />,
    );

    expect(screen.getByText(/Add or enable an evidence connector/)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Add query" }),
    ).not.toBeInTheDocument();
  });

  it("saves a query from the add dialog and shows it in the list", async () => {
    const created = {
      id: "q2",
      connectorId: "018f0000-0000-7000-8000-000000000001",
      connectorName: "Prometheus",
      connectorType: "prometheus",
      name: "Checkout up",
      queryType: "promql" as const,
      template: 'up{job="checkout"}',
      parameterSchema: {},
      allowlist: { metrics: [] },
      maxRows: 100,
      maxBytes: 1048576,
      maxSeconds: 10,
      status: "active" as const,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    jest.mocked(createSreDiagnosticQuery).mockResolvedValue({
      success: true,
      query: created,
      message: "Saved query created",
    });

    render(
      <DiagnosticQueriesAdminView
        loadError={null}
        setupOptions={{
          connectors: [
            {
              id: "018f0000-0000-7000-8000-000000000001",
              name: "Prometheus",
              type: "prometheus",
              status: "valid",
            },
          ],
        }}
        initialQueries={[]}
      />,
    );

    fireEvent.click(screen.getAllByRole("button", { name: /add query/i })[0]);
    fireEvent.change(screen.getByPlaceholderText("High latency by route"), {
      target: { value: "Checkout up" },
    });
    fireEvent.change(
      screen.getByPlaceholderText(
        'sum(rate(http_request_duration_seconds_count{service="$service"}[5m])) by (route)',
      ),
      { target: { value: 'up{job="checkout"}' } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Save query" }));

    await waitFor(() =>
      expect(createSreDiagnosticQuery).toHaveBeenCalledTimes(1),
    );
    expect(await screen.findByText("Checkout up")).toBeInTheDocument();
  });

  function renderCreateDialog() {
    return render(
      <DiagnosticQueriesAdminView
        loadError={null}
        setupOptions={{
          connectors: [
            {
              id: "018f0000-0000-7000-8000-000000000001",
              name: "Prometheus",
              type: "prometheus",
              status: "valid",
            },
          ],
        }}
        initialQueries={[]}
      />,
    );
  }

  it("names the missing field instead of silently ignoring Save query", async () => {
    jest.mocked(createSreDiagnosticQuery).mockClear();
    jest.mocked(toast.error).mockClear();
    renderCreateDialog();

    fireEvent.click(screen.getAllByRole("button", { name: /add query/i })[0]);
    fireEvent.change(
      screen.getByPlaceholderText(
        'sum(rate(http_request_duration_seconds_count{service="$service"}[5m])) by (route)',
      ),
      { target: { value: 'up{job="checkout"}' } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Save query" }));

    expect(toast.error).toHaveBeenCalledWith("Add a title for the query");
    expect(createSreDiagnosticQuery).not.toHaveBeenCalled();
  });

  it("shows the server's field error and keeps the dialog open", async () => {
    jest.mocked(toast.error).mockClear();
    jest.mocked(createSreDiagnosticQuery).mockResolvedValue({
      success: false,
      error: "Invalid diagnostic query definition",
      fieldErrors: { name: ["A saved query with this name already exists"] },
    });
    renderCreateDialog();

    fireEvent.click(screen.getAllByRole("button", { name: /add query/i })[0]);
    fireEvent.change(screen.getByPlaceholderText("High latency by route"), {
      target: { value: "Checkout up" },
    });
    fireEvent.change(
      screen.getByPlaceholderText(
        'sum(rate(http_request_duration_seconds_count{service="$service"}[5m])) by (route)',
      ),
      { target: { value: 'up{job="checkout"}' } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Save query" }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Title: A saved query with this name already exists",
      ),
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("reports a failed request instead of doing nothing", async () => {
    jest.mocked(toast.error).mockClear();
    jest.mocked(createSreDiagnosticQuery).mockRejectedValue(new Error("offline"));
    renderCreateDialog();

    fireEvent.click(screen.getAllByRole("button", { name: /add query/i })[0]);
    fireEvent.change(screen.getByPlaceholderText("High latency by route"), {
      target: { value: "Checkout up" },
    });
    fireEvent.change(
      screen.getByPlaceholderText(
        'sum(rate(http_request_duration_seconds_count{service="$service"}[5m])) by (route)',
      ),
      { target: { value: 'up{job="checkout"}' } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Save query" }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Could not save the query. Try again.",
      ),
    );
  });
});
