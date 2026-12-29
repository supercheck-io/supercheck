import { act, fireEvent, render, screen } from "@testing-library/react";

import { PagedList } from "./paged-list";

const list = (names: string[]) => (
  <main><div data-fit-frame=""><div data-fit-columns=""><div data-fit-column=""><PagedList label="Pages" rows={names.map((name) => <li key={name}>{name}</li>)} /></div></div></div></main>
);
const names = (count: number, name = "Row") => Array.from({ length: count }, (_, index) => `${name} ${index + 1}`);
const shown = () => screen.getAllByRole("listitem").map((row) => row.textContent);
const next = () => screen.getByRole("button", { name: "Go to next page" });

const matchMedia = window.matchMedia;
beforeEach(() => { window.matchMedia = (() => ({ matches: false })) as unknown as typeof window.matchMedia; });
afterEach(() => { window.matchMedia = matchMedia; });

it("keeps the keyboard focus on the button that led to the last page", () => {
  render(list(names(7)));
  next().focus();
  fireEvent.click(next());
  expect(next()).toHaveAttribute("aria-disabled", "true");
  expect(next()).toHaveFocus();
  fireEvent.click(next());
  expect(screen.getByRole("navigation")).toHaveTextContent("Page 2 of 2");
});

it("stays on the first page when the list got shorter and grows again", () => {
  const { rerender } = render(list(names(7)));
  fireEvent.click(next());
  rerender(list(names(4)));
  expect(shown()).toHaveLength(4);
  rerender(list(names(7)));
  expect(shown()[0]).toBe("Row 1");
});

it("keeps the page size when the rows of another page are lower", () => {
  const observers: (() => void)[] = [];
  const saved = [globalThis.ResizeObserver, globalThis.requestAnimationFrame] as const;
  window.matchMedia = (() => ({ matches: true })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver = class { constructor(run: () => void) { observers.push(run); } observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  globalThis.requestAnimationFrame = (run) => { run(0); return 0; };
  const rects = jest.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    // The column is its pager and the rows, which count as nothing here.
    const height = this.tagName === "LI" ? (this.textContent!.startsWith("High") ? 60 : 30) : this.matches("[data-fit-column]") && this.querySelector("[data-fit-pager]") ? 44 : 0;
    return { height, top: 0, bottom: this.tagName === "MAIN" ? 400 : 0 } as DOMRect;
  });
  render(list([...names(5, "High"), ...names(20, "Low")]));
  expect(shown()).toHaveLength(5);
  fireEvent.click(next());
  act(() => observers.forEach((run) => run()));
  expect(shown()).toEqual(names(5, "Low"));
  rects.mockRestore();
  [globalThis.ResizeObserver, globalThis.requestAnimationFrame] = saved;
});
