import { render, screen } from "@testing-library/react";
import type { CellContext } from "@tanstack/react-table";

import { columns, deliveryAttempts } from "./columns";
import type { AlertHistory } from "./schema";

jest.mock("./open-incident-cell", () => ({
  ...jest.requireActual("./open-incident-cell"),
  OpenIncidentCell: ({ alertHistoryId, targetName }: { alertHistoryId: string; targetName: string }) => (
    <button type="button" data-alert-id={alertHistoryId}>open {targetName}</button>
  ),
}));

const incidentColumn = columns.find((column) => column.id === "incident")!;
const renderIncidentCell = (alert: Partial<AlertHistory>) => {
  const original = { id: "a1", type: "monitor_failure", status: "sent", message: "Down", targetName: "api", incident: null, ...alert } as AlertHistory;
  const cell = incidentColumn.cell as (ctx: CellContext<AlertHistory, unknown>) => React.ReactNode;
  render(<>{cell({ row: { original } } as CellContext<AlertHistory, unknown>)}</>);
};

describe("alert history Incident column", () => {
  it("links to the incident the alert belongs to", () => {
    renderIncidentCell({ incident: { id: "inc-1", number: 7 } });
    expect(screen.getByRole("link", { name: "#7" })).toHaveAttribute("href", "/incidents/inc-1");
  });

  it("offers Open incident for a failed delivery too", () => {
    renderIncidentCell({ status: "failed" });
    expect(screen.getByRole("button", { name: "open api" })).toBeInTheDocument();
  });

  it("offers Open incident for a sent failure with no incident", () => {
    renderIncidentCell({});
    expect(screen.getByRole("button", { name: "open api" })).toHaveAttribute("data-alert-id", "a1");
  });

  it("offers no Open incident for an alert of a deleted target", () => {
    renderIncidentCell({ targetDeleted: true });
    expect(screen.queryByRole("button")).toBeNull();
  });

  it.each([{ type: "monitor_recovery" }, { status: "pending" as never }])("shows a dash for %j", (alert) => {
    renderIncidentCell(alert);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("-")).toBeInTheDocument();
  });
});

describe("alert history Status column", () => {
  const statusColumn = columns.find((column) => (column as { accessorKey?: string }).accessorKey === "status")!;
  const renderStatus = (alert: Partial<AlertHistory>) => {
    const original = { id: "a1", type: "monitor_failure", status: "failed", message: "Down", targetName: "api", ...alert } as AlertHistory;
    const cell = statusColumn.cell as (ctx: CellContext<AlertHistory, unknown>) => React.ReactNode;
    render(<>{cell({ row: { original, getValue: () => original.status } } as unknown as CellContext<AlertHistory, unknown>)}</>);
  };

  it("gives the reason of a failure that has no attempt log", () => {
    renderStatus({ metadata: { errorMessage: "Slack channel not found" } });
    expect(screen.getByRole("button", { name: "failed: Slack channel not found" })).toBeInTheDocument();
  });

  it("lists the delivery attempts behind a focusable badge", () => {
    renderStatus({ metadata: { delivery: { attemptLog: [{ n: 1, status: 503, ms: 210 }, { n: 2, error: "timeout", ms: 10000 }] } } });
    expect(screen.getByTestId("delivery-attempts")).toHaveAccessibleName("failed, 2 attempts");
  });

  it("shows a plain badge without an attempt log", () => {
    renderStatus({ status: "sent" });
    expect(screen.queryByTestId("delivery-attempts")).toBeNull();
    expect(screen.getByText("sent")).toBeInTheDocument();
  });

  it("parses only well-formed attempts, at most 4", () => {
    const log = [{ n: 1, ms: 1 }, { bad: true }, { n: 2, ms: 1 }, { n: 3, ms: 1 }, { n: 4, ms: 1 }, { n: 5, ms: 1 }];
    expect(deliveryAttempts({ metadata: { delivery: { attemptLog: log } } } as unknown as AlertHistory).map((a) => a.n)).toEqual([1, 2, 3, 4]);
    expect(deliveryAttempts({ metadata: { delivery: { attemptLog: "x" } } } as unknown as AlertHistory)).toEqual([]);
  });
});

describe("alert history Type column for warnings", () => {
  const typeColumn = columns.find((column) => (column as { accessorKey?: string }).accessorKey === "type")!;
  const renderType = (alert: Partial<AlertHistory>) => {
    const original = { id: "a1", type: "monitor_warning", status: "sent", message: "Late", targetName: "backup", ...alert } as AlertHistory;
    const cell = typeColumn.cell as (ctx: CellContext<AlertHistory, unknown>) => React.ReactNode;
    render(<>{cell({ row: { original, getValue: () => original.type } } as unknown as CellContext<AlertHistory, unknown>)}</>);
  };

  it("labels a warning and names its kind from the registry", () => {
    renderType({ metadata: { warning: { kind: "heartbeat_late" } } });
    expect(screen.getByText("Warning")).toBeInTheDocument();
    expect(screen.getByTestId("alert-warning-kind")).toHaveTextContent("Ping is late");
  });

  it("shows no kind for an unknown or missing kind", () => {
    renderType({ metadata: { warning: { kind: "nope" } } });
    expect(screen.getByText("Warning")).toBeInTheDocument();
    expect(screen.queryByTestId("alert-warning-kind")).toBeNull();
  });

  it("offers no Open incident for a warning", () => {
    renderIncidentCell({ type: "monitor_warning" });
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("alert history Title column", () => {
  const titleColumn = columns.find((column) => (column as { accessorKey?: string }).accessorKey === "targetName")!;
  const renderTitle = (alert: Partial<AlertHistory>) => {
    const original = { id: "a1", targetName: "api", targetType: "monitor", ...alert } as AlertHistory;
    const cell = titleColumn.cell as (ctx: CellContext<AlertHistory, unknown>) => React.ReactNode;
    render(<>{cell({ row: { original, getValue: () => original.targetName } } as unknown as CellContext<AlertHistory, unknown>)}</>);
  };

  it("labels the alert of a deleted monitor or job under its stored name", () => {
    renderTitle({ targetDeleted: true, targetType: "job" });
    expect(screen.getByText("api")).toBeInTheDocument();
    expect(screen.getByTestId("alert-target-deleted")).toHaveTextContent("Deleted job");
  });

  it("shows no label for a live target", () => {
    renderTitle({});
    expect(screen.queryByTestId("alert-target-deleted")).toBeNull();
  });
});

describe("alert history Provider column", () => {
  const providerColumn = columns.find((column) => column.id === "notificationProvider")! as {
    accessorFn: (alert: AlertHistory, index: number) => string;
    cell: (ctx: CellContext<AlertHistory, unknown>) => React.ReactNode;
  };
  const renderProvider = (alert: Partial<AlertHistory>) => {
    const original = { id: "a1", ...alert } as AlertHistory;
    render(<>{providerColumn.cell({ row: { original, getValue: () => providerColumn.accessorFn(original, 0) } } as unknown as CellContext<AlertHistory, unknown>)}</>);
  };

  it("names the paging service of a preset webhook channel, as the Channels tab does", () => {
    renderProvider({ notificationProvider: "webhook", metadata: { provider: { type: "webhook", preset: "pagerduty" } } });
    expect(screen.getByText("PagerDuty")).toBeInTheDocument();
  });

  it.each([{ type: "webhook" }, { type: "webhook", preset: "custom" }])("keeps Webhook for %j", (provider) => {
    renderProvider({ notificationProvider: "webhook", metadata: { provider } });
    expect(screen.getByText("Webhook")).toBeInTheDocument();
  });
});
