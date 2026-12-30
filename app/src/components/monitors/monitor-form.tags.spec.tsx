import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Tag } from "@/components/ui/tag-selector";

const api: Tag = { id: "t-api", name: "api", color: null };
const prod: Tag = { id: "t-prod", name: "prod", color: "#10B981" };
const mockSave = jest.fn();
let mockMonitorTags: { data?: Tag[]; isFetchedAfterMount?: boolean; isSuccess?: boolean; isError?: boolean } = {};

jest.mock("@/hooks/use-tags", () => ({
  useMonitorTags: () => mockMonitorTags,
  useSaveMonitorTags: () => ({ mutateAsync: mockSave }),
}));
// Stand-in for the picker: adds "prod" to whatever is selected.
jest.mock("./monitor-tags-field", () => ({
  MonitorTagsField: ({ value, onChange, disabled }: { value: Tag[]; onChange: (tags: Tag[]) => void; disabled?: boolean }) => (
    <button type="button" disabled={disabled} onClick={() => onChange([...value, prod])}>
      Tags: {value.map((tag) => tag.name).join(",") || "none"}
    </button>
  ),
}));
jest.mock("./location-config-section", () => ({ LocationConfigSection: () => null }));
jest.mock("@/components/shared/test-selector", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/alerts/alert-settings", () => ({ AlertSettings: () => null }));
const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn(), back: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: jest.fn() }) }));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ currentProject: { id: "p1", userRole: "project_editor" } }), useOpenedProjectId: () => "p1" }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxMonitorNotificationChannels: 5 }) }));
jest.mock("@/hooks/use-locations", () => ({ useAvailableLocations: () => ({ locations: [], isLoading: false }) }));
jest.mock("@/hooks/use-tests", () => ({ useTest: () => ({ data: undefined }) }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import { toast } from "sonner";
import { MonitorForm, type FormValues } from "./monitor-form";

const initialData = {
  name: "Homepage",
  type: "website",
  target: "https://example.com",
  interval: "1800",
  websiteConfig_enableSslCheck: false,
} as FormValues;

beforeEach(() => {
  jest.clearAllMocks();
  mockMonitorTags = {};
  global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "m1" }) }) as jest.Mock;
});

const openAdvanced = () => fireEvent.click(screen.getByRole("button", { name: /^Advanced/, expanded: false }));
const renderEdit = () => {
  const view = render(<MonitorForm editMode id="m1" monitorType="website" initialData={initialData} />);
  openAdvanced();
  return view;
};

describe("monitor form tags", () => {
  // Opening it once the tags arrive would move the page under the user, so the closed line names them.
  it("names tags that load later on the closed section", async () => {
    mockMonitorTags = { data: [api], isFetchedAfterMount: true, isSuccess: true };
    render(<MonitorForm editMode id="m1" monitorType="website" initialData={initialData} />);
    await waitFor(() => expect(screen.getByRole("button", { name: /^Advanced/, expanded: false })).toHaveTextContent("1 tag"));
  });

  it("keeps the picker disabled in edit until the monitor's tags have loaded", () => {
    renderEdit();
    expect(screen.getByRole("button", { name: /^Tags:/ })).toBeDisabled();
  });

  it("saves the tag changes against the loaded set after the monitor update", async () => {
    mockMonitorTags = { data: [api], isFetchedAfterMount: true, isSuccess: true };
    renderEdit();
    const picker = await screen.findByRole("button", { name: "Tags: api" });
    expect(picker).toBeEnabled();
    fireEvent.click(picker);
    fireEvent.click(screen.getByRole("button", { name: /Update Monitor/ }));

    await waitFor(() => expect(mockSave).toHaveBeenCalledWith({ monitorId: "m1", from: ["t-api"], to: ["t-api", "t-prod"] }));
    expect(global.fetch).toHaveBeenCalledWith("/api/monitors/m1", expect.objectContaining({ method: "PUT" }));
    expect(mockPush).toHaveBeenCalledWith("/monitors/m1");
  });

  it("keeps a title the user already changed when the tags load later", async () => {
    const { rerender } = renderEdit();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Homepage EU" } });
    mockMonitorTags = { data: [api], isFetchedAfterMount: true, isSuccess: true };
    rerender(<MonitorForm editMode id="m1" monitorType="website" initialData={initialData} />);

    expect(await screen.findByRole("button", { name: "Tags: api" })).toBeEnabled();
    expect(screen.getByLabelText("Title")).toHaveValue("Homepage EU");
  });

  it("waits for this visit's fetch instead of trusting cached tags, and says when the load fails", () => {
    mockMonitorTags = { data: [api], isFetchedAfterMount: false };
    const { rerender } = renderEdit();
    expect(screen.getByRole("button", { name: /^Tags:/ })).toBeDisabled();
    mockMonitorTags = { isError: true };
    rerender(<MonitorForm editMode id="m1" monitorType="website" initialData={initialData} />);
    expect(screen.getByText("Tags could not be loaded. Reload the page to change them.")).toBeInTheDocument();
  });

  it("ignores cached tags when this visit's refresh failed", () => {
    mockMonitorTags = { data: [api], isFetchedAfterMount: true, isSuccess: false, isError: true };
    renderEdit();
    expect(screen.getByRole("button", { name: /^Tags:/ })).toBeDisabled();
    expect(screen.getByText("Tags could not be loaded. Reload the page to change them.")).toBeInTheDocument();
  });

  it("submits a tag whose creator account was deleted", async () => {
    const orphan = { id: "t-old", name: "legacy", color: null, createdByUserId: null } as unknown as Tag;
    mockMonitorTags = { data: [orphan], isFetchedAfterMount: true, isSuccess: true };
    renderEdit();
    fireEvent.click(await screen.findByRole("button", { name: "Tags: legacy" }));
    fireEvent.click(screen.getByRole("button", { name: /Update Monitor/ }));
    await waitFor(() => expect(mockSave).toHaveBeenCalledWith({ monitorId: "m1", from: ["t-old"], to: ["t-old", "t-prod"] }));
  });

  it("still navigates and says so when the tags fail to save", async () => {
    mockMonitorTags = { data: [], isFetchedAfterMount: true, isSuccess: true };
    mockSave.mockRejectedValueOnce(new Error("One or more tags no longer exist"));
    renderEdit();
    fireEvent.click(await screen.findByRole("button", { name: "Tags: none" }));
    fireEvent.click(screen.getByRole("button", { name: /Update Monitor/ }));

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/monitors/m1"));
    expect(toast.error).toHaveBeenCalledWith("Monitor saved, but its tags could not be saved", {
      description: "One or more tags no longer exist",
    });
  });

  it("passes the picked tags to the wizard with the form data", async () => {
    const onSave = jest.fn();
    render(<MonitorForm hideAlerts monitorType="website" onSave={onSave} />);
    openAdvanced();
    fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "Homepage" } });
    fireEvent.change(screen.getByLabelText(/Target|URL|Website address/i), { target: { value: "https://example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Tags: none" }));
    fireEvent.click(screen.getByRole("button", { name: /next/i }));

    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0].formData.tags).toEqual([prod]);
    expect(onSave.mock.calls[0][0].apiData).not.toHaveProperty("tags");
  });
});

describe("monitor form saves over what it loaded", () => {
  const sent = (call: number) => JSON.parse((global.fetch as jest.Mock).mock.calls[call][1].body as string).expectedUpdatedAt;
  const respond = (status: number, body: object) =>
    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: status < 400, status, json: async () => body });

  it("sends the loaded version, shows a refusal, and after a save that was not scheduled sends that save's version", async () => {
    mockMonitorTags = { data: [api], isFetchedAfterMount: true, isSuccess: true };
    render(<MonitorForm editMode id="m1" monitorType="website" initialData={initialData} updatedAt="2026-01-01T00:00:00.000Z" />);
    openAdvanced();
    fireEvent.click(await screen.findByRole("button", { name: "Tags: api" }));
    const save = async () => {
      const button = screen.getByRole("button", { name: /Update Monitor/ });
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);
    };

    respond(409, { error: "Monitor changed since you opened it — reload" });
    await save();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Failed to update monitor", { description: "Monitor changed since you opened it — reload" }));
    expect(sent(0)).toBe("2026-01-01T00:00:00.000Z");

    respond(503, { error: "Monitor saved, but updating the check schedule failed.", updatedAt: "2026-01-02T00:00:00.000Z" });
    await save();
    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(2));
    expect(sent(1)).toBe("2026-01-01T00:00:00.000Z");
    await save();
    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(3));
    expect(sent(2)).toBe("2026-01-02T00:00:00.000Z");
  });
});
