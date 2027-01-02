import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";

const check = jest.fn();
jest.mock("@/actions/check-status-page-address", () => ({ checkStatusPageAddress: (...a: unknown[]) => check(...a) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1" }));
import { AddressField } from "./address-field";

const page = { id: "page", address: "acme" };
function Field({ error, start = "", existing }: { error?: string; start?: string; existing?: typeof page }) {
  const [value, setValue] = useState(start);
  return <AddressField id="a" domain="example.test" value={value} onChange={setValue} error={error} page={existing} />;
}
const show = (props: Parameters<typeof Field>[0] = {}) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Field {...props} />
    </QueryClientProvider>,
  );
const input = () => screen.getByLabelText("Address");
const type = (value: string) => fireEvent.change(input(), { target: { value } });
const settle = async () => {
  await act(async () => void (await jest.advanceTimersByTimeAsync(450)));
  // The answer reaches the screen one timer later.
  await act(async () => void (await jest.advanceTimersByTimeAsync(10)));
};

beforeEach(() => {
  jest.useFakeTimers();
  check.mockReset().mockResolvedValue({ success: true, free: true });
});
afterEach(() => jest.useRealTimers());

it("asks once, for the value the person stopped at", async () => {
  show();
  expect(screen.getByRole("status")).toHaveTextContent("random address");
  for (const value of ["a", "ac", "Acme Status"]) type(value);
  expect(input()).toHaveValue("acme-status");
  expect(screen.getByRole("status")).toHaveTextContent("Checking");
  await settle();
  expect(check).toHaveBeenCalledTimes(1);
  expect(check).toHaveBeenCalledWith({ address: "acme-status", statusPageId: undefined }, "p1");
  expect(screen.getByRole("status")).toHaveTextContent("This address is free.");
});

it("says a name is taken and fills in the suggestion", async () => {
  check.mockResolvedValueOnce({ success: true, free: false, message: null, suggestion: "acme-2" });
  show();
  type("acme");
  await settle();
  expect(input()).toBeInvalid();
  expect(screen.getByRole("status")).toHaveTextContent(/taken/i);
  fireEvent.click(screen.getByRole("button", { name: "Use acme-2" }));
  await settle();
  expect(input()).toHaveValue("acme-2");
  expect(input()).toBeValid();
});

it("explains a wrong form, and not before the person stops typing", async () => {
  show();
  type("ab");
  expect(input()).toBeValid();
  await settle();
  expect(input()).toBeInvalid();
  expect(screen.getByRole("status")).toHaveTextContent(/3 to 40/);
});

it("does not ask about the address the page has", async () => {
  show({ start: "acme", existing: page });
  await settle();
  expect(check).not.toHaveBeenCalled();
  expect(screen.getByRole("status")).toHaveTextContent("Visitors open the page here.");
});

it.each([["a refusal", () => check.mockResolvedValueOnce({ success: false, message: "x" })], ["a lost connection", () => check.mockRejectedValueOnce(new Error("offline"))]])(
  "does not block saving after %s",
  async (_name, fail) => {
    fail();
    show();
    type("acme");
    await settle();
    expect(input()).toBeValid();
    expect(screen.getByRole("status")).toHaveTextContent("Saving checks it again.");
  },
);

it("offers a free name when a save was refused for an address that was free before", async () => {
  const client = new QueryClient();
  const field = (error?: string) => <QueryClientProvider client={client}><Field error={error} start="acme" /></QueryClientProvider>;
  const view = render(field());
  await settle();
  expect(screen.getByRole("status")).toHaveTextContent("This address is free.");
  check.mockResolvedValue({ success: true, free: false, message: null, suggestion: "acme-2" });
  view.rerender(field("This address is taken. Try another one."));
  await settle();
  expect(screen.getByRole("button", { name: "Use acme-2" })).toBeInTheDocument();
});
