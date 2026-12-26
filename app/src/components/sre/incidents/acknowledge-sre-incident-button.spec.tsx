import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { AcknowledgeSreIncidentButton } from "./acknowledge-sre-incident-button";

const mockAcknowledge = jest.fn();
jest.mock("@/actions/sre-incident-lifecycle", () => ({ acknowledgeSreIncident: (input: unknown) => mockAcknowledge(input) }));
let mockOthers: { id: string; number: number; title: string }[] | undefined;
jest.mock("@/hooks/use-on-call", () => ({ ON_CALL_QUERY_KEY: ["on-call"], useIncidentPaging: () => ({ data: { paging: { others: mockOthers } } }) }));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ projectId: "p-1" }) }));
const mockToast = { success: jest.fn(), error: jest.fn() };
jest.mock("sonner", () => ({ toast: { success: (text: string) => mockToast.success(text), error: (text: string) => mockToast.error(text) } }));

const show = () => render(<QueryClientProvider client={new QueryClient()}><AcknowledgeSreIncidentButton incidentId="i-1" number={1} /></QueryClientProvider>);

beforeEach(() => {
  jest.clearAllMocks();
  mockOthers = undefined;
  mockAcknowledge.mockResolvedValue({ success: true, message: "Incident acknowledged" });
});

it("offers only Acknowledge for an incident that was paged alone", async () => {
  show();
  expect(screen.queryByRole("button", { name: /Acknowledge all/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Acknowledge" }));
  await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith("Incident acknowledged"));
  expect(mockAcknowledge.mock.calls).toEqual([[{ incidentId: "i-1" }]]);
});

it("acknowledges exactly the incidents on screen, and names the one that was refused", async () => {
  mockOthers = [{ id: "i-2", number: 2, title: "B" }, { id: "i-3", number: 3, title: "C" }];
  mockAcknowledge.mockImplementation(async ({ incidentId }: { incidentId: string }) => incidentId === "i-2" ? { success: false, error: "Incident not found" } : { success: true, message: "Incident acknowledged" });
  show();
  fireEvent.click(screen.getByRole("button", { name: "Acknowledge all (3)" }));
  await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("Not acknowledged: #2. Open it and try again."));
  expect(mockAcknowledge.mock.calls.map(([input]) => input.incidentId)).toEqual(["i-1", "i-2", "i-3"]);
  expect(mockToast.success).not.toHaveBeenCalled();
});
