import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { IncidentUpdateDialog, incidentUpdateFormSchema } from "./incident-update-dialog";

const mockUpdate = jest.fn();
jest.mock("@/actions/update-incident-status", () => ({
  updateIncidentStatus: (...args: unknown[]) => mockUpdate(...args),
}));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

const base = {
  deliverNotifications: true,
  restoreComponentStatus: false,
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
    fireEvent.click(screen.getByRole("button", { name: "Post Update" }));
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ deliverNotifications: true })));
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
    fireEvent.click(screen.getByRole("button", { name: "Post Update" }));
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
