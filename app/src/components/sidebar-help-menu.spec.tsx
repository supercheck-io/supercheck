import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { SidebarHelpMenu } from "./sidebar-help-menu";
import { SidebarProvider } from "@/components/ui/sidebar";

const mockToast = { success: jest.fn(), error: jest.fn() };
jest.mock("sonner", () => ({ toast: { success: (m: string) => mockToast.success(m), error: (m: string) => mockToast.error(m) } }));
jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
const mockConfig = { isCloudHosted: false, isFetched: true, error: null as Error | null };
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => mockConfig }));

const open = (version?: string) => {
  render(<SidebarProvider><SidebarHelpMenu version={version} /></SidebarProvider>);
  // Radix opens dropdowns on pointerdown/keyboard, not click.
  fireEvent.keyDown(screen.getByRole("button", { name: "Help" }), { key: "Enter" });
};

describe("SidebarHelpMenu", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Object.assign(mockConfig, { isCloudHosted: false, isFetched: true, error: null });
  });

  it("links Docs and Changelog in a new tab", () => {
    open("v1.8.0");
    for (const [name, href] of [["Docs", "https://supercheck.io/docs/app/welcome"], ["Changelog", "https://supercheck.io/changelog"]]) {
      const link = screen.getByRole("menuitem", { name: new RegExp(`^${name}`) });
      expect(link).toHaveAttribute("href", href);
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
    }
  });

  it("links Cloud system status in a new tab on Cloud", () => {
    mockConfig.isCloudHosted = true;
    open("v1.8.0");
    const link = screen.getByRole("menuitem", { name: /^System status/ });
    expect(link).toHaveAttribute("href", "https://status.supercheck.io");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it.each([
    ["self-hosted", { isCloudHosted: false }],
    ["config still loading", { isCloudHosted: true, isFetched: false }],
    ["config failed", { isCloudHosted: true, error: new Error("x") }],
  ])("hides system status when %s", (_, config) => {
    Object.assign(mockConfig, config);
    open("v1.8.0");
    expect(screen.queryByRole("menuitem", { name: /^System status/ })).toBeNull();
  });

  it("copies the running version", async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    open("v1.8.0");
    fireEvent.click(screen.getByRole("menuitem", { name: /copy version/ }));
    await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith("Version copied"));
    expect(writeText).toHaveBeenCalledWith("Supercheck v1.8.0");
  });

  it("says so when the clipboard is unavailable", async () => {
    Object.assign(navigator, { clipboard: undefined });
    open("v1.8.0");
    fireEvent.click(screen.getByRole("menuitem", { name: /copy version/ }));
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("Could not copy the version"));
  });

  it("hides the version row when the build has no release version", () => {
    open("");
    expect(screen.getAllByRole("menuitem")).toHaveLength(2);
    expect(screen.queryByText(/Supercheck v/)).toBeNull();
  });
});
