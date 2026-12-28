import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CallNumber } from "./call-number";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
import { toast } from "sonner";

let view: unknown;
let failure: { status: number; error: string } | null;
const fetchMock = jest.fn(async (_url: string, init?: RequestInit) =>
  init?.method && failure ? { ok: false, status: failure.status, json: async () => ({ error: failure!.error }) } : { ok: true, status: 200, json: async () => (init?.method ? { success: true, ...(init.method === "POST" && init.body ? { call: "call-1", key: "7" } : {}) } : view) });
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

it("says what confirming agrees to, shows the key to press and notices when it was pressed", async () => {
  view = { available: true, number: null };
  show();
  const input = await screen.findByLabelText("Phone number, with country code");
  expect(input).toHaveAccessibleDescription(/you agree that Supercheck calls it when you are on call/);
  fireEvent.change(input, { target: { value: "+15005550006" } });
  view = { available: true, number: { lastDigits: "06", verified: false, calling: "call-1" } };
  fireEvent.click(await button("Call me to confirm"));
  expect(await screen.findByText("Press 7 on your phone")).toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledWith("/api/me/call-number", expect.objectContaining({ method: "POST", body: JSON.stringify({ number: "+15005550006" }) }));
  view = { available: true, number: { lastDigits: "06", verified: true, calling: null } };
  expect(await screen.findByText("Verified", {}, { timeout: 4000 })).toBeInTheDocument();
  expect(screen.queryByText(/Press 7/)).toBeNull();
});

it("says when nobody confirmed, and keeps the number for another try", async () => {
  view = { available: true, number: null };
  show();
  fireEvent.change(await screen.findByLabelText("Phone number, with country code"), { target: { value: "+15005550006" } });
  view = { available: true, number: { lastDigits: "06", verified: false, calling: null } };
  fireEvent.click(await button("Call me to confirm"));
  expect(await screen.findByText("This number is not confirmed yet")).toBeInTheDocument();
  expect(screen.queryByText("7")).toBeNull();
  fireEvent.click(await button("Call again"));
  expect(await screen.findByLabelText("Phone number, with country code")).toHaveValue("+15005550006");
});

it("does not invent a key after a reload", async () => {
  view = { available: true, number: { lastDigits: "06", verified: false, calling: "call-1" } };
  show();
  expect(await screen.findByText("We are calling you")).toBeInTheDocument();
  expect(await button("Call again")).toBeEnabled();
});

it("hides its key when another tab started a newer call", async () => {
  view = { available: true, number: null };
  show();
  fireEvent.change(await screen.findByLabelText("Phone number, with country code"), { target: { value: "+15005550006" } });
  view = { available: true, number: { lastDigits: "07", verified: false, calling: "call-2" } };
  fireEvent.click(await button("Call me to confirm"));
  expect(await screen.findByText("We are calling you")).toBeInTheDocument();
  expect(screen.queryByText(/Press 7/)).toBeNull();
});

it("shows why a call could not be made", async () => {
  view = { available: true, number: null };
  failure = { status: 429, error: "Too many calls. Try again later." };
  show();
  fireEvent.change(await screen.findByLabelText("Phone number, with country code"), { target: { value: "+15005550006" } });
  fireEvent.click(await button("Call me to confirm"));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Too many calls. Try again later."));
});

it("calls to test, and removes the number after a confirmation", async () => {
  view = { available: true, number: { lastDigits: "06", verified: true, calling: null } };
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
  view = { available: false, number: { lastDigits: "06", verified: true, calling: null } };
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
