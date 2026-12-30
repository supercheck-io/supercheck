import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { ServiceFormDialog } from "./service-form-dialog";

const mockAssignees = jest.fn();
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p-opened" }));
jest.mock("@/hooks/use-sre", () => ({ useSreIncidentAssignees: () => mockAssignees() }));
const mockCreate = jest.fn();
const mockUpdate = jest.fn();
jest.mock("@/actions/sre-services", () => ({ createSreService: (...args: unknown[]) => mockCreate(...args), updateSreService: (input: unknown) => mockUpdate(input) }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

beforeAll(() => {
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Element.prototype.scrollIntoView = jest.fn();
  Element.prototype.hasPointerCapture = jest.fn();
});

const service = {
  id: "s1", name: "api", description: null, tier: "3", environment: null, ownerTeam: null,
  ownerUserId: "gone", repoUrl: null, otelServiceName: null, slackChannel: null, status: "active",
  tags: [], createdAt: new Date(), updatedAt: new Date(),
} as never;

describe("ServiceFormDialog stale owner", () => {
  it("shows a stored owner who is no longer eligible so it can be cleared", () => {
    mockAssignees.mockReturnValue({ data: { success: true, assignees: [{ id: "u2", name: "Ann", image: null }] } });
    render(<ServiceFormDialog open onOpenChange={() => {}} onSaved={() => {}} service={service} />);
    expect(screen.getAllByText("Current owner (no longer eligible)").length).toBeGreaterThan(0);
  });
  it("does not flag the owner while assignees are still loading", () => {
    mockAssignees.mockReturnValue({ data: undefined });
    render(<ServiceFormDialog open onOpenChange={() => {}} onSaved={() => {}} service={service} />);
    expect(screen.queryByText("Current owner (no longer eligible)")).toBeNull();
  });
});

describe("ServiceFormDialog Advanced section", () => {
  const plain = { ...(service as object), ownerUserId: null };
  const form = (value: object | null = null) => render(<ServiceFormDialog open onOpenChange={() => {}} onSaved={() => {}} service={value as never} />);
  const toggle = () => fireEvent.click(screen.getByRole("button", { name: /^Advanced/ }));
  const submit = () => fireEvent.click(screen.getByTestId("submit-service-btn"));
  const shown = () => screen.queryByLabelText("Environment") !== null;

  beforeEach(() => {
    mockAssignees.mockReturnValue({ data: { success: true, assignees: [] } });
    mockCreate.mockReset().mockResolvedValue({ success: true, message: "Saved" });
    mockUpdate.mockReset().mockResolvedValue({ success: true, message: "Saved" });
  });

  it("starts with only Title and Owner", () => {
    form();
    expect(screen.getByLabelText("Title *")).toBeInTheDocument();
    expect(screen.getByLabelText("Owner (emailed for SEV1-2)")).toBeInTheDocument();
    for (const label of ["Tier", "Status", "Environment", "Owner team", "OpenTelemetry service", "Slack channel", "Repository URL", "Tags", "Description"]) {
      expect(screen.queryByLabelText(label)).not.toBeInTheDocument();
    }
  });

  it("keeps and submits what was typed before it was closed", async () => {
    form();
    fireEvent.change(screen.getByLabelText("Title *"), { target: { value: "api" } });
    toggle();
    fireEvent.change(screen.getByLabelText("Environment"), { target: { value: "staging" } });
    fireEvent.change(screen.getByLabelText("Tags"), { target: { value: "a, b" } });
    toggle();
    expect(shown()).toBe(false);
    submit();
    await waitFor(() => expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ name: "api", environment: "staging", tags: ["a", "b"], tier: "3", status: "active" }), "p-opened"));
  });

  it("opens on an error in one of its fields and says what is wrong", async () => {
    mockCreate.mockResolvedValue({ success: false, error: "Check the form", fieldErrors: { environment: ["Too long"] } });
    form();
    submit();
    expect(await screen.findByText("Too long")).toBeInTheDocument();
  });

  it("stays closed for an error up front", async () => {
    mockCreate.mockResolvedValue({ success: false, error: "Check the form", fieldErrors: { name: ["Title is required"] } });
    form();
    submit();
    expect(await screen.findByText("Title is required")).toBeInTheDocument();
    expect(shown()).toBe(false);
  });

  it("is closed when editing a service left at the defaults", () => {
    form(plain);
    expect(shown()).toBe(false);
  });

  it.each([{ tier: "1" }, { status: "deprecated" }, { environment: "prod" }, { ownerTeam: "payments" }, { repoUrl: "https://example.com/r" }, { otelServiceName: "api" }, { slackChannel: "#a" }, { description: "x" }, { tags: ["x"] }])(
    "is open when editing a service with %j", (value) => {
      form({ ...plain, ...value });
      expect(shown()).toBe(true);
    });

  it("submits the stored values of a service even after it was closed", async () => {
    form({ ...plain, environment: "prod", description: "Takes payments" });
    toggle();
    submit();
    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({ id: "s1", environment: "prod", description: "Takes payments" })));
  });
});
