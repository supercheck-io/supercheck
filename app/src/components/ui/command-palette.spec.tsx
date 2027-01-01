import { act, fireEvent, render, screen } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";

import type { SearchGroup } from "@/lib/project-search";
import { CommandSearch, openCommandMenu } from "./command-search";

jest.mock("@/hooks/use-admin-status", () => ({ useAdminStatus: () => ({}) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({}) }));
const mockPush = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock("@/components/ui/sidebar", () => ({ useSidebar: () => ({ setOpenMobile: jest.fn() }) }));
let mockProjectId: string | null = "project-1";
jest.mock("@/hooks/use-project-context", () => ({ useProjectContextSafe: () => ({ projectId: mockProjectId }) }));
Element.prototype.scrollIntoView = jest.fn();

type Request = { q: string; project: string; signal: AbortSignal; answer: (groups: SearchGroup[], status?: number) => Promise<void> };
let requests: Request[];

beforeEach(() => {
  jest.useFakeTimers();
  mockProjectId = "project-1";
  mockPush.mockClear();
  requests = [];
  global.fetch = jest.fn((url: string, init: RequestInit) => new Promise((resolve, reject) => {
    init.signal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    requests.push({
      q: new URL(url, "http://localhost").searchParams.get("q")!,
      project: new Headers(init.headers).get("x-project-id")!,
      signal: init.signal!,
      answer: (groups, status = 200) => act(async () => {
        resolve({ ok: status === 200, status, json: async () => ({ groups }) });
        await jest.advanceTimersByTimeAsync(1);
      }),
    });
  })) as never;
});
afterEach(() => jest.useRealTimers());

const group = (type: SearchGroup["type"], ...names: Array<string | [string, string]>): SearchGroup => ({
  type, more: false, items: names.map((entry) => (typeof entry === "string" ? { id: `${type}-${entry}`, name: entry } : { id: `${type}-${entry[0]}`, name: entry[0], state: entry[1] })),
});

function open() {
  const client = new QueryClient();
  const ui = () => <QueryClientProvider client={client}><CommandSearch /></QueryClientProvider>;
  const view = render(ui());
  act(() => openCommandMenu());
  return { rerender: () => view.rerender(ui()) };
}
const input = () => screen.getByRole("combobox");
const type = async (value: string, wait = 200) => {
  fireEvent.change(input(), { target: { value } });
  await act(() => jest.advanceTimersByTimeAsync(wait));
};
const options = () => screen.queryAllByRole("option").map((option) => option.textContent);
const selected = () => screen.getByRole("option", { selected: true });
const headings = () => Array.from(document.querySelectorAll("[cmdk-group]:not([hidden]) [cmdk-group-heading]")).map((heading) => heading.textContent);

it("is today's list of pages and actions until two letters are typed", async () => {
  open();
  const before = options();
  expect(before.length).toBeGreaterThan(10);
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
  await type(" a ", 1000);
  await type("", 1000);
  expect(options()).toEqual(before);
  expect(requests).toHaveLength(0);
});

it("asks once typing rests for 200 ms, for the opened project", async () => {
  open();
  await type("che", 199);
  await type("checkout", 199);
  expect(requests).toHaveLength(0);
  await act(() => jest.advanceTimersByTimeAsync(1));
  expect(requests.map(({ q, project }) => [q, project])).toEqual([["checkout", "project-1"]]);
});

it("lists what it found above the pages, in the server's order, with states in words", async () => {
  open();
  await type("monitor");
  await requests[0]!.answer([
    group("incidents", ["Z monitor is down", "sev2"], ["A monitor is slow", "sev4"]),
    group("monitors", ["Monitor page", "down"], ["Monitor beat", "late"]),
    group("jobs", ["Monitor tests", "failed"]),
    group("services", ["Monitor service", "active"], ["Old monitor service", "deprecated"]),
    group("statusPages", ["Monitor status", "draft"]),
    group("requirements", ["Monitor rule", "missing"]),
    group("onCall", "Monitor crew"),
  ]);
  expect(options().slice(0, 10)).toEqual([
    "Z monitor is downSEV2, open", "A monitor is slowSEV4, open", "Monitor pageDown", "Monitor beatLate", "Monitor testsFailed",
    "Monitor service", "Old monitor serviceDeprecated", "Monitor statusDraft", "Monitor ruleNo test yet", "Monitor crew",
  ]);
  expect(headings().slice(0, 7)).toEqual(["Open incidents", "Monitors", "Jobs", "Services", "Status pages", "Requirements", "On-call schedules"]);
  // Today's pages still follow.
  expect(options().slice(10)).toContain("Monitors");
  expect(screen.getByRole("status")).toHaveTextContent("10 results in this project");
});

it("selects the first result for the keyboard and the screen reader, and Enter opens it", async () => {
  open();
  await type("monitors");
  expect(selected()).toHaveTextContent("Monitors");
  await requests[0]!.answer([group("monitors", "All monitors"), group("tests", "Monitors test")]);
  expect(selected()).toHaveTextContent("All monitors");
  expect(input()).toHaveAttribute("aria-activedescendant", selected().id);
  fireEvent.keyDown(input(), { key: "ArrowDown" });
  expect(selected()).toHaveTextContent("Monitors test");
  fireEvent.keyDown(input(), { key: "Enter" });
  expect(mockPush).toHaveBeenCalledWith("/playground/tests-Monitors test");
});

it("leaves the row alone that someone moved to while the search was running", async () => {
  open();
  await type("status");
  fireEvent.keyDown(input(), { key: "ArrowDown" });
  const chosen = selected().textContent;
  await requests[0]!.answer([group("tests", "Status test")]);
  expect(options()[0]).toBe("Status test");
  expect(selected()).toHaveTextContent(chosen!);
});

it("drops an answer that arrives late", async () => {
  open();
  await type("check");
  await type("login");
  expect(requests[0]!.signal.aborted).toBe(true);
  await requests[1]!.answer([group("tests", "Login test")]);
  await requests[0]!.answer([group("tests", "Checkout test")]);
  expect(options()).toContain("Login test");
  expect(options()).not.toContain("Checkout test");
});

it("keeps only the rows that still match while the next answer is on its way", async () => {
  open();
  await type("check");
  await requests[0]!.answer([group("tests", "Checkout test", "Check login")]);
  await type("checko", 0);
  expect(options()).toContain("Checkout test");
  expect(options()).not.toContain("Check login");
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
});

it("shows nothing of the old project after a switch, and asks the new one", async () => {
  const view = open();
  await type("checkout");
  mockProjectId = "project-2";
  view.rerender();
  await act(() => jest.advanceTimersByTimeAsync(1));
  expect(requests.map(({ project }) => project)).toEqual(["project-1", "project-2"]);
  await requests[0]!.answer([group("tests", "Checkout of project one")]);
  expect(options()).not.toContain("Checkout of project one");
  await requests[1]!.answer([group("tests", "Checkout of project two")]);
  expect(options()).toContain("Checkout of project two");
});

it("says so in one line when the search fails, and pages still open", async () => {
  open();
  await type("monitors");
  await requests[0]!.answer([], 500);
  const line = "Your monitors, tests and other items could not be searched.";
  expect(screen.getAllByText(line)).toHaveLength(2);
  expect(screen.getByRole("status")).toHaveTextContent(line);
  fireEvent.keyDown(input(), { key: "Enter" });
  expect(mockPush).toHaveBeenCalledWith("/monitors");
});

it("says so too when the browser is offline", async () => {
  onlineManager.setOnline(false);
  global.fetch = jest.fn().mockRejectedValue(new TypeError("Failed to fetch"));
  try {
    open();
    await type("checkout");
    await act(() => jest.advanceTimersByTimeAsync(1));
    expect(screen.getByRole("status")).toHaveTextContent("could not be searched");
  } finally {
    onlineManager.setOnline(true);
  }
});

it("says it is searching before it says that nothing was found", async () => {
  open();
  await type("zzqx", 0);
  expect(screen.getByText("Searching...")).toBeInTheDocument();
  await act(() => jest.advanceTimersByTimeAsync(200));
  expect(screen.getByText("Searching...")).toBeInTheDocument();
  await requests[0]!.answer([]);
  expect(screen.getByText("No results found.")).toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent("No results in this project");
});

it("links to the filtered list when there are more than five", async () => {
  open();
  await type("50% & up");
  await requests[0]!.answer([{ ...group("jobs", "1", "2", "3", "4", "5"), more: true }, { ...group("statusPages", "Page"), more: true }]);
  expect(screen.getByRole("status")).toHaveTextContent("6 or more results in this project");
  expect(options()).toContain("All status pages");
  fireEvent.click(screen.getByText('All jobs with "50% & up"'));
  expect(mockPush).toHaveBeenCalledWith("/jobs?q=50%25%20%26%20up");
});

it("offers no list that could miss the matches, and says how to see more", async () => {
  open();
  await type("check");
  await requests[0]!.answer([{ ...group("tests", "Check 1", "Check 2"), more: true, overList: true }]);
  expect(headings()[0]).toBe("Tests, first 2. Type more to narrow it down");
  expect(screen.queryByText(/^All tests/)).not.toBeInTheDocument();
});

it("shows only the failure when no page matches either", async () => {
  open();
  await type("zzqx");
  await requests[0]!.answer([], 500);
  expect(screen.getByRole("status")).toHaveTextContent("could not be searched");
  expect(screen.queryByText("No results found.")).not.toBeInTheDocument();
});

it("shows the address of a monitor that was found by it", async () => {
  open();
  await type("example");
  await requests[0]!.answer([{ type: "monitors", more: false, items: [{ id: "m1", name: "Shop", state: "up", address: "https://example.com" }] }]);
  expect(options()[0]).toBe("Shophttps://example.comUp");
});

it("asks again when it is opened again, so no old state shows", async () => {
  open();
  await type("checkout");
  await requests[0]!.answer([group("monitors", ["Checkout", "down"])]);
  fireEvent.keyDown(document.body, { key: "Escape" });
  act(() => openCommandMenu());
  expect(input()).toHaveValue("");
  await type("checkout");
  expect(options()).not.toContain("CheckoutDown");
  expect(requests).toHaveLength(2);
});
