import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Phones } from "./phones";

let mockSelfHosted = false;
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ isSelfHosted: mockSelfHosted }) }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
import { toast } from "sonner";

const phone = { id: "d1", name: "Pixel 11", platform: "android", appVersion: "1.0.0", pushEnabled: false, lastSeenAt: "2026-12-23T10:00:00Z", lastPushAt: null };
const fetchMock = jest.fn();
const show = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Phones /></QueryClientProvider>);

beforeEach(() => {
  let phones = [phone];
  global.fetch = fetchMock.mockReset().mockImplementation(async (_url: string, init?: { method: string }) => {
    if (init?.method === "DELETE") phones = [];
    return { ok: true, status: 200, json: async () => ({ devices: phones }) };
  });
});

it("shows a phone that cannot ring and signs it out after a confirmation", async () => {
  show();
  expect(await screen.findByText("Pixel 11")).toBeInTheDocument();
  expect(screen.getByText("Alerts off")).toBeInTheDocument();
  expect(screen.getByText("Last alert never")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Sign out Pixel 11" }));
  fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
  await waitFor(() => expect(screen.queryByText("Pixel 11")).toBeNull());
  expect(fetchMock).toHaveBeenCalledWith("/api/mobile/devices/d1", { method: "DELETE" });
  expect(toast.success).toHaveBeenCalledWith("Signed out Pixel 11");
});

it("asks for the phones again on a reload, and does not keep them in the browser", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnMount: false } } });
  client.setQueryData(["mobile-devices"], [phone], { updatedAt: Date.now() - 120_000 });
  fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ devices: [] }) });
  render(<QueryClientProvider client={client}><Phones /></QueryClientProvider>);
  await waitFor(() => expect(screen.queryByText("Pixel 11")).toBeNull());
  expect(client.getQueryCache().find({ queryKey: ["mobile-devices"] })?.meta).toEqual({ persist: false });
});

it("keeps the phone listed when the sign-out fails", async () => {
  show();
  await screen.findByText("Pixel 11");
  fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
  fireEvent.click(screen.getByRole("button", { name: "Sign out Pixel 11" }));
  fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
  await waitFor(() => expect(toast.error).toHaveBeenCalled());
  expect(screen.getByText("Pixel 11")).toBeInTheDocument();
});

it("says how to add a phone when there is none", async () => {
  fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ devices: [] }) });
  show();
  expect(await screen.findByText(/Phones that are signed in to the Supercheck app appear here/)).toBeInTheDocument();
  expect(screen.getByText(/The Supercheck phone app is coming\./)).toBeInTheDocument();
  expect(screen.queryByRole("listitem")).toBeNull();
});

it("says that the phones could not be loaded instead of that there are none", async () => {
  fetchMock.mockResolvedValue({ ok: false, status: 500 });
  show();
  expect(await screen.findByRole("alert")).toHaveTextContent("Failed to load your phones");
  expect(screen.queryByText(/No phone is signed in/)).toBeNull();
});

it("does not point people on a self-hosted server to an app that cannot sign in there", async () => {
  mockSelfHosted = true;
  fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ devices: [] }) });
  show();
  expect(await screen.findByText(/works with Supercheck Cloud, not with a self-hosted server/)).toBeInTheDocument();
  expect(screen.queryByText(/app is coming/)).toBeNull();
  mockSelfHosted = false;
});
