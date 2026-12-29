import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { IncidentUpdateDialog, incidentUpdateFormSchema } from "./incident-update-dialog";

const mockUpdate = jest.fn();
jest.mock("@/actions/update-incident-status", () => ({
  updateIncidentStatus: (...args: unknown[]) => mockUpdate(...args),
}));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

const base = {
  deliverNotifications: true,
  restoreComponentStatus: false,
  maintenanceNotifications: false,
  body: "A sufficiently long update body",
};

describe("incident update scheduled validation", () => {
  it("requires a maintenance window when the status is scheduled", () => {
    const result = incidentUpdateFormSchema.safeParse({
      ...base,
      status: "scheduled",
      scheduledFor: "",
      scheduledUntil: "",
    });
    expect(result.success).toBe(false);
    if (!result.success)
      expect(result.error.issues.map((issue) => issue.path.join("."))).toEqual([
        "scheduledFor",
        "scheduledUntil",
      ]);
  });

  it("rejects a window that ends in the past", () => {
    const result = incidentUpdateFormSchema.safeParse({
      ...base,
      status: "scheduled",
      scheduledFor: "2020-01-01T10:00",
      scheduledUntil: "2020-01-01T11:00",
    });
    expect(result.success).toBe(false);
  });

  it("accepts a future maintenance window", () => {
    const result = incidentUpdateFormSchema.safeParse({
      ...base,
      status: "scheduled",
      scheduledFor: "2099-01-01T10:00",
      scheduledUntil: "2099-01-01T11:00",
    });
    expect(result.success).toBe(true);
  });

  it("accepts the server's 1 to 10000 message range", () => {
    expect(
      incidentUpdateFormSchema.safeParse({ ...base, status: "monitoring", body: "Fixed", scheduledFor: "", scheduledUntil: "" }).success,
    ).toBe(true);
    expect(
      incidentUpdateFormSchema.safeParse({ ...base, status: "monitoring", body: "x".repeat(10000), scheduledFor: "", scheduledUntil: "" }).success,
    ).toBe(true);
    expect(
      incidentUpdateFormSchema.safeParse({ ...base, status: "monitoring", body: "x".repeat(10001), scheduledFor: "", scheduledUntil: "" }).success,
    ).toBe(false);
  });

  it("does not require a window for ordinary status updates", () => {
    expect(
      incidentUpdateFormSchema.safeParse({
        ...base,
        status: "monitoring",
        scheduledFor: "",
        scheduledUntil: "",
      }).success,
    ).toBe(true);
  });
});

describe("notify subscribers checkbox", () => {
  beforeEach(() => mockUpdate.mockReset());

  it("toasts Incident reopened when the server reopens a resolved incident", async () => {
    mockUpdate.mockResolvedValue({ success: true, reopened: true });
    render(
      <IncidentUpdateDialog
        open
        onOpenChange={jest.fn()}
        statusPageId="sp-1"
        onSuccess={jest.fn()}
        incident={{ id: "i-1", name: "Checkout slow", status: "resolved", affectedComponentsCount: 0 }}
      />,
    );
    fireEvent.change(screen.getByLabelText("Update Message *"), { target: { value: "Still broken" } });
    fireEvent.click(screen.getByRole("button", { name: "Post update" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Incident reopened"));
  });

  it("starts unchecked for a new post, and submits deliverNotifications true once ticked", async () => {
    mockUpdate.mockResolvedValue({ success: true });
    render(
      <IncidentUpdateDialog
        open
        onOpenChange={jest.fn()}
        statusPageId="sp-1"
        onSuccess={jest.fn()}
        incident={{ id: "i-1", name: "Checkout slow", status: "investigating", affectedComponentsCount: 0 }}
      />,
    );
    const notify = screen.getByRole("checkbox", { name: "Notify subscribers" });
    expect(notify).not.toBeChecked();
    fireEvent.click(notify);
    fireEvent.change(screen.getByLabelText("Update Message *"), { target: { value: "Fixed and verified" } });
    fireEvent.click(screen.getByRole("button", { name: "Post update" }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ deliverNotifications: true }), { expectedStatus: "investigating" }));
  });
});

describe("restore components checkbox", () => {
  beforeEach(() => mockUpdate.mockReset());
  const renderDialog = (incident: Partial<Parameters<typeof IncidentUpdateDialog>[0]["incident"] & object>) =>
    render(
      <IncidentUpdateDialog
        open
        onOpenChange={jest.fn()}
        statusPageId="sp-1"
        onSuccess={jest.fn()}
        incident={{ id: "i-1", name: "Checkout slow", status: "investigating", affectedComponentsCount: 2, ...incident }}
      />,
    );
  const pickResolved = () => {
    fireEvent.click(screen.getByRole("combobox"));
    fireEvent.click(screen.getByRole("option", { name: "Resolved" }));
  };

  it("is checked by default when resolving a post with affected components, and can be unchecked", () => {
    renderDialog({});
    pickResolved();
    const box = screen.getByRole("checkbox", { name: "Restore components to operational" });
    expect(box).toBeChecked();
    fireEvent.click(box);
    expect(box).not.toBeChecked();
  });

  const submit = async () => {
    fireEvent.change(screen.getByLabelText("Update Message *"), { target: { value: "Fixed and verified" } });
    fireEvent.click(screen.getByRole("button", { name: "Post update" }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalled());
    return mockUpdate.mock.calls[0][0] as { status: string; restoreComponentStatus: boolean };
  };

  it("submits restoreComponentStatus true when resolving with the default, and false once unchecked", async () => {
    mockUpdate.mockResolvedValue({ success: true });
    renderDialog({});
    pickResolved();
    expect(await submit()).toMatchObject({ status: "resolved", restoreComponentStatus: true });

    mockUpdate.mockClear();
    fireEvent.click(screen.getByRole("checkbox", { name: "Restore components to operational" }));
    expect(await submit()).toMatchObject({ status: "resolved", restoreComponentStatus: false });
  });

  it("submits restoreComponentStatus false for a post with no affected components", async () => {
    mockUpdate.mockResolvedValue({ success: true });
    renderDialog({ affectedComponentsCount: 0 });
    pickResolved();
    expect(await submit()).toMatchObject({ restoreComponentStatus: false });
  });

  it("is unchecked on open for a post that is already resolved", () => {
    renderDialog({ status: "resolved" });
    expect(screen.getByRole("checkbox", { name: "Restore components to operational" })).not.toBeChecked();
  });

  it("defaults on again after switching away from Resolved and back", () => {
    renderDialog({});
    pickResolved();
    fireEvent.click(screen.getByRole("checkbox", { name: "Restore components to operational" }));
    fireEvent.click(screen.getByRole("combobox"));
    fireEvent.click(screen.getByRole("option", { name: "Monitoring" }));
    expect(screen.queryByRole("checkbox", { name: "Restore components to operational" })).not.toBeInTheDocument();
    pickResolved();
    expect(screen.getByRole("checkbox", { name: "Restore components to operational" })).toBeChecked();
  });

  it("stays unchecked when the post has no affected components", () => {
    renderDialog({ affectedComponentsCount: 0 });
    pickResolved();
    expect(screen.getByRole("checkbox", { name: "Restore components to operational" })).not.toBeChecked();
  });
});

// SC-448: the start and end notice choice made when scheduling can be changed while those notices are still to come.
describe("maintenance start and end notices", () => {
  beforeEach(() => mockUpdate.mockReset());
  const label = "Notify subscribers when maintenance starts and ends";
  const renderDialog = (incident: Partial<Parameters<typeof IncidentUpdateDialog>[0]["incident"] & object>) =>
    render(
      <IncidentUpdateDialog
        open
        onOpenChange={jest.fn()}
        statusPageId="sp-1"
        onSuccess={jest.fn()}
        incident={{ id: "i-1", name: "DB upgrade", status: "scheduled", affectedComponentsCount: 1, ...incident }}
      />,
    );
  const post = () => {
    fireEvent.change(screen.getByLabelText("Update Message *"), { target: { value: "Moved to a quieter hour" } });
    fireEvent.click(screen.getByRole("button", { name: "Post update" }));
  };

  it("shows the stored choice for scheduled maintenance and sends the changed one", async () => {
    mockUpdate.mockResolvedValue({ success: true });
    renderDialog({
      autoTransitionDeliverNotificationsAtEnd: false,
      scheduledFor: new Date(Date.now() + 3_600_000),
      scheduledUntil: new Date(Date.now() + 7_200_000),
    });
    const notices = screen.getByRole("checkbox", { name: label });
    expect(notices).not.toBeChecked();
    fireEvent.click(notices);
    post();
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ maintenanceNotifications: true, deliverNotifications: false }), { expectedStatus: "scheduled" }));
  });

  it("offers it for maintenance in progress, whose end notice is still to come", async () => {
    mockUpdate.mockResolvedValue({ success: true });
    renderDialog({ status: "monitoring", autoTransitionDeliverNotificationsAtEnd: true, scheduledUntil: new Date(Date.now() + 3_600_000) });
    expect(screen.getByRole("checkbox", { name: label })).toBeChecked();
    fireEvent.click(screen.getByRole("checkbox", { name: label }));
    post();
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ maintenanceNotifications: false }), { expectedStatus: "monitoring" }));
  });

  it("sends nothing when the box is left as it was, so a stale dialog cannot undo a newer change", async () => {
    mockUpdate.mockResolvedValue({ success: true });
    renderDialog({ autoTransitionDeliverNotificationsAtEnd: true, scheduledFor: new Date(Date.now() + 3_600_000), scheduledUntil: new Date(Date.now() + 7_200_000) });
    expect(screen.getByRole("checkbox", { name: label })).toBeChecked();
    post();
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ maintenanceNotifications: undefined }), { expectedStatus: "scheduled" }));
  });

  it("is absent, and not sent, for an incident with no notices to come", async () => {
    mockUpdate.mockResolvedValue({ success: true });
    renderDialog({ status: "monitoring", scheduledUntil: null });
    expect(screen.queryByRole("checkbox", { name: label })).toBeNull();
    post();
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ maintenanceNotifications: undefined }), { expectedStatus: "monitoring" }));
  });
});

it("sends the status it was opened on, and keeps the typed text when the incident has changed since", async () => {
  mockUpdate.mockReset();
  mockUpdate.mockResolvedValue({ success: false, message: "The public incident changed since it was read; refresh and try again" });
  const onStale = jest.fn();
  const onOpenChange = jest.fn();
  render(
    <IncidentUpdateDialog
      open
      onOpenChange={onOpenChange}
      onStale={onStale}
      statusPageId="sp-1"
      onSuccess={jest.fn()}
      incident={{ id: "i-1", name: "Checkout slow", status: "investigating", affectedComponentsCount: 0 }}
    />,
  );
  fireEvent.change(screen.getByLabelText("Update Message *"), { target: { value: "Still working on it" } });
  fireEvent.click(screen.getByRole("button", { name: "Post update" }));
  await waitFor(() => expect(onStale).toHaveBeenCalled());
  expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ incidentId: "i-1" }), { expectedStatus: "investigating" });
  expect(toast.error).toHaveBeenCalledWith("Failed to update incident", {
    description: "The incident changed since you opened this. Copy your message, then close and reopen it.",
  });
  expect(screen.getByLabelText("Update Message *")).toHaveValue("Still working on it");
  expect(onOpenChange).not.toHaveBeenCalled();
});
