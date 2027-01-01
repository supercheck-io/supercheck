import { act, fireEvent, render, screen } from "@testing-library/react";
import { ProjectSwitcher } from "./project-switcher";
import { SidebarProvider } from "@/components/ui/sidebar";

const mockSwitch = jest.fn().mockResolvedValue(true);
const mockProjects = [
  { id: "p1", name: "A Web", organizationName: "Acme" },
  { id: "p2", name: "Web", organizationName: "Acme" },
  { id: "p3", name: "API", organizationName: "Acme" },
];
jest.mock("@/hooks/use-project-context", () => ({
  useProjectContext: () => ({ currentProject: mockProjects[2], projects: mockProjects, loading: false, switchProject: mockSwitch }),
}));
jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

const open = () => {
  jest.useFakeTimers();
  render(<SidebarProvider><ProjectSwitcher /></SidebarProvider>);
  fireEvent.keyDown(screen.getByRole("button", { name: /Supercheck/ }), { key: "Enter" });
  act(() => { jest.advanceTimersByTime(100); });
  const search = screen.getByPlaceholderText("Search projects...");
  expect(search).toHaveFocus();
  return search;
};
afterEach(() => { jest.useRealTimers(); mockSwitch.mockClear(); });

it("moves from the search field into the list with ArrowDown", () => {
  // Tab does reach the first project; the arrow keys, which the menu promises, are swallowed by the field.
  fireEvent.keyDown(open(), { key: "ArrowDown" });
  act(() => { jest.advanceTimersByTime(100); });
  expect(document.activeElement).toHaveAttribute("role", "menuitem");
});

it("says which project is the current one", () => {
  open();
  const current = screen.getByRole("menuitem", { name: /API/ });
  expect(current.getAttribute("aria-current") ?? current.getAttribute("aria-checked") ?? (/current|selected/i.test(current.textContent ?? "") ? "text" : null)).not.toBeNull();
});
