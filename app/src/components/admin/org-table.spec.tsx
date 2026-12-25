import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { OrgTable } from "./org-table";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
const org = { id: "o-1", name: "Acme", slug: "acme", ownerEmail: "owner@example.com", memberCount: 1, projectCount: 1, createdAt: "2026-01-01T00:00:00.000Z" };
const fetchMock = jest.fn();
beforeEach(() => { fetchMock.mockReset().mockResolvedValue({ ok: true, json: async () => ({ success: true }) }); global.fetch = fetchMock as never; });

it.each([
  ["on", null, true],
  ["off", "2026-01-02T00:00:00.000Z", false],
])("turns on-call %s only after a confirmation", async (word, onCallEnabledAt, onCall) => {
  render(<QueryClientProvider client={new QueryClient()}><OrgTable organizations={[{ ...org, onCallEnabledAt }] as never} /></QueryClientProvider>);
  fireEvent.keyDown(await screen.findByRole("button", { name: "Actions for Acme" }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name: `Turn ${word} on-call (beta)` }));
  expect(fetchMock).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("button", { name: `Turn ${word}` }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/admin/organizations/o-1", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ onCall }) })));
});
