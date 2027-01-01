import { act, renderHook } from "@testing-library/react";
import { useKeptFilters } from "./use-kept-filters";

let mockPath = "/monitors";
let mockScope = "p1:anna";
jest.mock("./use-draft-scope", () => ({ useDraftScope: () => mockScope }));
jest.mock("next/navigation", () => ({ usePathname: () => mockPath }));
const clean = { search: "", columns: [], sorting: [] };
const open = (initial: Parameters<typeof useKeptFilters>[1] = clean, enabled = true) => renderHook(() => useKeptFilters(enabled, initial));

beforeEach(() => {
  mockPath = "/monitors";
  mockScope = "p1:anna";
  window.history.replaceState({ __NA: true }, "", "/monitors");
  const list = open();
  act(() => {
    list.result.current.setSearch("checkout");
    list.result.current.setColumns([{ id: "status", value: ["down"] }]);
    list.result.current.setSorting([{ id: "name", desc: true }]);
  });
  list.unmount();
});

it("shows a list as it was left after Back, and keeps the router's own state", () => {
  expect(open().result.current).toMatchObject({ search: "checkout", columns: [{ id: "status", value: ["down"] }], sorting: [{ id: "name", desc: true }] });
  expect(window.history.state.__NA).toBe(true);
});

it("starts another list clean, also while the entry is still that of the page before it", () => {
  mockPath = "/tests";
  expect(open().result.current).toMatchObject(clean);
});

it("starts a new visit clean", () => {
  window.history.pushState({ __NA: true }, "", "/monitors");
  expect(open().result.current).toMatchObject(clean);
});

it("lets the search of a link go first, without the filters that were kept", () => {
  expect(open({ ...clean, search: "login" }).result.current).toMatchObject({ search: "login", columns: [] });
});

it("leaves the filters of a page's main list alone when another table is shown", () => {
  expect(open(clean, false).result.current).toMatchObject(clean);
  expect(window.history.state.listFilters.search).toBe("checkout");
});

it.each(["p2:anna", "p1:ben"])("starts clean in another project and for another person (%s)", (scope) => {
  mockScope = scope;
  expect(open().result.current).toMatchObject(clean);
});
