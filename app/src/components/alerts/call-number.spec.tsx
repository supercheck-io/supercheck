import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CallNumber } from "./call-number";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
import { toast } from "sonner";

let view: unknown;
let failure: { status: number; error: string } | null;
const fetchMock = jest.fn(async (_url: string, init?: RequestInit) =>
  init?.method && failure ? { ok: false, status: failure.status, json: async () => ({ error: failure!.error }) } : { ok: true, status: 200, json: async () => (init?.method ? { success: true } : view) });
const show = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><CallNumber /></QueryClientProvider>);
const button = (name: string) => screen.findByRole("button", { name });

beforeEach(() => {
  jest.clearAllMocks();
  failure = null;
  global.fetch = fetchMock as unknown as typeof fetch;
});

it("shows nothing where no calls are made", async () => {
  view = null;
  const { container } = show();
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  expect(container).toBeEmptyDOMElement();
});

it("does not ask for a number when the plan has no calls", async () => {
  view = { available: false, number: null };
  show();
  expect(await screen.findByText(/whose plan includes phone calls/)).toBeInTheDocument();
  expect(screen.queryByRole("textbox")).toBeNull();
});

it("says what verifying agrees to, calls with a code and verifies it", async () => {
  view = { available: true, number: null };
  show();
  const input = await screen.findByLabelText("Phone number, with country code");
  expect(input).toHaveAccessibleDescription(/you agree that Supercheck calls it when you are on call/);
  fireEvent.change(input, { target: { value: "+15005550006" } });
  view = { available: true, number: { lastDigits: "06", verified: false } };
  fireEvent.click(await button("Call me with a code"));
  fireEvent.change(await screen.findByLabelText("Code from the call to the number ending in 06"), { target: { value: "123 456" } });
  expect(fetchMock).toHaveBeenCalledWith("/api/me/call-number", expect.objectContaining({ method: "POST", body: JSON.stringify({ number: "+15005550006" }) }));

  failure = { status: 400, error: "That code is not right." };
  fireEvent.click(await button("Verify number"));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("That code is not right."));
  failure = null;
  view = { available: true, number: { lastDigits: "06", verified: true } };
  fireEvent.click(await button("Verify number"));
  expect(await screen.findByText("Verified")).toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledWith("/api/me/call-number", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ code: "123 456" }) }));
});

it("calls to test, and removes the number after a confirmation", async () => {
  view = { available: true, number: { lastDigits: "06", verified: true } };
  show();
  fireEvent.click(await button("Call me to test"));
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("We are calling you"));
  expect(fetchMock).toHaveBeenCalledWith("/api/me/call-number/test", { method: "POST" });
  await waitFor(() => expect(screen.getByRole("button", { name: "Remove" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  expect(await screen.findByRole("alertdialog")).toHaveTextContent("Remove the number ending in 06?");
  view = { available: true, number: null };
  fireEvent.click(await button("Remove"));
  expect(await screen.findByLabelText("Phone number, with country code")).toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledWith("/api/me/call-number", { method: "DELETE" });
});

it("can still remove a number after the plan ended, but not test it", async () => {
  view = { available: false, number: { lastDigits: "06", verified: true } };
  show();
  expect(await button("Call me to test")).toBeDisabled();
  expect(screen.getByRole("button", { name: "Remove" })).toBeEnabled();
  expect(screen.getByText(/You are not called now/)).toBeInTheDocument();
});

it("says that the number could not be loaded instead of hiding it", async () => {
  fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ error: "x" }) });
  view = { available: true, number: null };
  show();
  expect(await screen.findByText("Failed to load your number")).toBeInTheDocument();
  fireEvent.click(await button("Retry"));
  expect(await screen.findByLabelText("Phone number, with country code")).toBeInTheDocument();
});
