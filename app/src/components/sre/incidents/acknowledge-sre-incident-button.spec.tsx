import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { AcknowledgeAllButton, AcknowledgeSreIncidentButton } from "./acknowledge-sre-incident-button";

const mockAcknowledge = jest.fn();
jest.mock("@/actions/sre-incident-lifecycle", () => ({ acknowledgeSreIncident: (input: unknown) => mockAcknowledge(input) }));
jest.mock("@/hooks/use-on-call", () => ({ ON_CALL_QUERY_KEY: ["on-call"] }));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ projectId: "p-1" }) }));
const mockToast = { success: jest.fn(), error: jest.fn() };
jest.mock("sonner", () => ({ toast: { success: (text: string) => mockToast.success(text), error: (text: string) => mockToast.error(text) } }));

const show = (button: React.ReactNode) => render(<QueryClientProvider client={new QueryClient()}>{button}</QueryClientProvider>);

beforeEach(() => {
  jest.clearAllMocks();
  mockAcknowledge.mockResolvedValue({ success: true, message: "Incident acknowledged" });
});

it("acknowledges the one incident", async () => {
  show(<AcknowledgeSreIncidentButton incident={{ id: "i-1", number: 1 }} />);
  fireEvent.click(screen.getByRole("button", { name: "Acknowledge" }));
  await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith("Incident acknowledged"));
  expect(mockAcknowledge.mock.calls).toEqual([[{ incidentId: "i-1" }]]);
});

it("acknowledges exactly the incidents given, and names the one that was refused", async () => {
  mockAcknowledge.mockImplementation(async ({ incidentId }: { incidentId: string }) => incidentId === "i-2" ? { success: false, error: "Incident not found" } : { success: true, message: "Incident acknowledged" });
  show(<AcknowledgeAllButton incidents={[{ id: "i-1", number: 1 }, { id: "i-2", number: 2 }, { id: "i-3", number: 3, runId: "r-3" }]} />);
  fireEvent.click(screen.getByRole("button", { name: "Acknowledge all (3)" }));
  await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("Not acknowledged: #2. Open it and try again."));
  expect(mockAcknowledge.mock.calls.map(([input]) => input.incidentId)).toEqual(["i-1", "i-2", "i-3"]);
  expect(mockAcknowledge).toHaveBeenLastCalledWith({ incidentId: "i-3", runId: "r-3" });
  expect(mockToast.success).not.toHaveBeenCalled();
});
