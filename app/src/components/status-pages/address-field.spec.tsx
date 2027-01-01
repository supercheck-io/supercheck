import { useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1" }));
import { PROJECT_HEADER } from "@/lib/project-header";
import { AddressField } from "./address-field";

const PAGE = "0192f0c1-1111-7000-8000-000000000001";
const fetchMock = jest.fn();
const fetchBefore = global.fetch;
const answer = (body: object, ok = true) => fetchMock.mockResolvedValue({ ok, json: async () => body });

function Host({ start = "", ...props }: { start?: string; saved?: string; statusPageId?: string; disabled?: boolean; error?: string }) {
  const [value, setValue] = useState(start);
  return <AddressField value={value} onChange={setValue} domain="supercheck.io" {...props} />;
}
const open = (props: Parameters<typeof Host>[0] = {}) =>
  render(<QueryClientProvider client={new QueryClient()}><Host {...props} /></QueryClientProvider>);
const field = () => screen.getByLabelText("Address");
const type = (value: string) => fireEvent.change(field(), { target: { value } });
/** The pause, then the answer. */
const pause = async () => {
  for (const ms of [450, 50]) await act(async () => { await jest.advanceTimersByTimeAsync(ms); });
};

beforeEach(() => {
  jest.useFakeTimers();
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(() => {
  jest.useRealTimers();
  global.fetch = fetchBefore;
});

it("asks once the typing pauses, and says when the name is free", async () => {
  answer({ available: true });
  open();
  expect(screen.getByRole("status")).toHaveTextContent("Leave it empty to use only the generated address.");
  type("harb");
  type("Harbor Goods");
  expect(field()).toHaveValue("harbor-goods");
  expect(screen.getByRole("status")).toHaveTextContent("Checking...");
  expect(fetchMock).not.toHaveBeenCalled();
  await pause();
  expect(fetchMock.mock.calls).toEqual([["/api/status-pages/address?name=harbor-goods", { headers: { [PROJECT_HEADER]: "p1" } }]]);
  expect(screen.getByRole("status")).toHaveTextContent("Free to use");
  expect(field()).toHaveAccessibleDescription(expect.stringContaining(".supercheck.io"));
});

it("offers a free name when this one is taken", async () => {
  answer({ available: false, message: "This address is taken", suggestion: "harbor-goods-2" });
  open({ statusPageId: PAGE });
  type("harbor-goods");
  await pause();
  expect(fetchMock.mock.calls[0]![0]).toBe(`/api/status-pages/address?name=harbor-goods&statusPageId=${PAGE}`);
  expect(screen.getByRole("status")).toHaveTextContent("This address is taken");
  expect(field()).toBeInvalid();
  answer({ available: true });
  fireEvent.click(screen.getByRole("button", { name: "Use harbor-goods-2" }));
  // An answer about another name is never shown for this one.
  expect(screen.getByRole("status")).toHaveTextContent("Checking...");
  await pause();
  expect(field()).toHaveValue("harbor-goods-2");
  expect(field()).toBeValid();
});

it("says at once what is wrong with a name, and then suggests another", async () => {
  answer({ available: false, message: "This address is reserved. Choose another one", suggestion: "login-status" });
  open();
  type("login");
  expect(screen.getByRole("status")).toHaveTextContent("This address is reserved. Choose another one");
  expect(screen.queryByRole("button", { name: /^Use / })).toBeNull();
  await pause();
  expect(screen.getByRole("button", { name: "Use login-status" })).toBeInTheDocument();
});

it("does not call a name taken when it could not be checked", async () => {
  answer({ error: "Too many checks. Wait a minute, then try again." }, false);
  open();
  type("harbor-goods");
  await pause();
  expect(screen.getByRole("status")).toHaveTextContent("Too many checks.");
  expect(field()).toBeValid();
});

it("does not ask about the address the page has", async () => {
  open({ start: "harbor-goods", saved: "harbor-goods" });
  await pause();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(screen.getByRole("status")).toHaveTextContent("The address of this page");
});

it("offers no change to someone who may only look", async () => {
  answer({ available: false, message: "This address is taken", suggestion: "x-2" });
  open({ start: "harbor-goods", disabled: true, error: "This address is taken" });
  await pause();
  expect(field()).toBeDisabled();
  expect(screen.queryByRole("button", { name: /^Use / })).toBeNull();
});
