import { render, screen } from "@testing-library/react";

const mockSession = jest.fn();
jest.mock("@/lib/session-cache", () => ({ getCachedAuthSession: () => mockSession() }));
jest.mock("@/lib/admin", () => ({ isAdmin: async () => false }));
jest.mock("@/lib/feature-flags", () => ({ isCloudHosted: () => true }));
jest.mock("next/navigation", () => ({ redirect: jest.fn() }));
jest.mock("@/components/app-sidebar", () => ({ AppSidebar: () => null }));
jest.mock("@/components/shell-main", () => ({ ShellMain: () => null }));
jest.mock("@/components/breadcrumb-context", () => ({ BreadcrumbProvider: () => null }));
jest.mock("@/components/breadcrumb-display", () => ({ BreadcrumbDisplay: () => null }));
jest.mock("@/components/ui/command-search", () => ({ CommandSearch: () => null }));
jest.mock("@/components/nav-user", () => ({ NavUser: () => null }));
jest.mock("@/components/community-links", () => ({ CommunityLinks: () => null }));
jest.mock("@/hooks/use-project-context", () => ({ ProjectContextProvider: () => null }));
jest.mock("@/lib/project-context", () => ({ requireProjectContext: jest.fn() }));
jest.mock("@/lib/create-capabilities", () => ({ NO_SHELL_CAPABILITIES: {}, shellCapabilities: jest.fn() }));

import AdminLayout from "./layout";

describe("Super Admin layout without two-factor", () => {
  it("tells the user to go to the app first, since this page has no account menu", async () => {
    mockSession.mockResolvedValue({ user: { role: "super_admin", twoFactorEnabled: false } });
    render(await AdminLayout({ children: null }));
    expect(screen.getByText(/Go to the app, open your account menu, select Account, then Security/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to the app" })).toHaveAttribute("href", "/");
  });
});
