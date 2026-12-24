import { fireEvent, render, screen } from "@testing-library/react";

const mockUsers: { value: Record<string, unknown> } = { value: { users: [], isLoading: false } };
const mockStats: { value: Record<string, unknown> | null } = { value: null };
const refetchUsers = jest.fn();
jest.mock("next/navigation", () => ({
  usePathname: () => "/super-admin",
  useRouter: () => ({ replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/components/breadcrumb-context", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: jest.fn() }) }));
jest.mock("@/hooks/use-super-admin", () => ({
  useSuperAdminStats: () => mockStats.value ?? {
    isLoading: false,
    stats: {
      users: { totalUsers: 1111, activeUsers: 2222, bannedUsers: 3, newUsersThisMonth: 4 },
      organizations: { totalOrganizations: 5555, totalProjects: 6666, totalJobs: 7777, totalTests: 8888, totalMonitors: 9999, totalRuns: 12345 },
    },
  },
  useSuperAdminUsers: () => mockUsers.value,
  useSuperAdminOrganizations: () => ({ organizations: [], isLoading: false }),
  useSuperAdminDataInvalidation: () => ({ invalidateStats: jest.fn(), invalidateUsers: jest.fn() }),
}));
jest.mock("@/components/admin/user-table", () => ({ UserTable: () => null }));
jest.mock("@/components/admin/org-table", () => ({ OrgTable: () => null }));
jest.mock("@/components/admin/locations-table", () => ({ LocationsTable: () => null }));

import SuperAdminPage from "./page";

describe("Super Admin users tab", () => {
  beforeEach(() => {
    jest.spyOn(require("next/navigation"), "useSearchParams").mockReturnValue(new URLSearchParams("tab=users"));
    refetchUsers.mockClear();
  });
  afterEach(() => jest.restoreAllMocks());

  it("shows an error with Retry when the users failed to load", () => {
    mockUsers.value = { users: [], isLoading: false, error: new Error("HTTP 500"), refetch: refetchUsers };
    render(<SuperAdminPage />);
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load users.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetchUsers).toHaveBeenCalled();
  });

  it("keeps the table and shows a Retry line when a refetch fails with cached users", () => {
    mockUsers.value = { users: [{ id: "1" }], isLoading: false, error: new Error("HTTP 500"), refetch: refetchUsers };
    render(<SuperAdminPage />);
    expect(screen.getByRole("alert")).toHaveTextContent("Could not refresh users.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetchUsers).toHaveBeenCalled();
  });

  it("names the number of users actually listed in the cap notice", () => {
    mockUsers.value = { users: [{ id: "1" }, { id: "2" }], truncated: true, isLoading: false };
    render(<SuperAdminPage />);
    expect(screen.getByText(/Showing the newest 2 users/)).toBeInTheDocument();
  });
});

describe("Super Admin overview", () => {
  beforeEach(() => {
    mockUsers.value = { users: [], isLoading: false };
    mockStats.value = null;
  });

  it("goes on loading while the saved data is restored, when nothing has failed", () => {
    mockStats.value = { stats: null, isLoading: false, error: null };
    render(<SuperAdminPage />);
    expect(screen.getByText("Loading admin dashboard...")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("offers Retry when the figures could not be loaded", () => {
    const refetch = jest.fn();
    mockStats.value = { stats: null, isLoading: false, error: new Error("HTTP 500"), refetch };
    render(<SuperAdminPage />);
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load the admin dashboard");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetch).toHaveBeenCalled();
  });

  it("shows each platform figure exactly once", () => {
    render(<SuperAdminPage />);
    for (const value of ["1,111", "2,222", "5,555", "6,666", "7,777", "8,888", "9,999", "12,345"]) {
      expect(screen.getAllByText(value)).toHaveLength(1);
    }
    expect(screen.queryByText("User Statistics")).toBeNull();
    expect(screen.queryByText("Platform Activity")).toBeNull();
    expect(screen.queryByText("Test Executions")).toBeNull();
  });

  it("keeps banned users and new users visible as subtitles", () => {
    render(<SuperAdminPage />);
    expect(screen.getByText("4 new this month")).toBeInTheDocument();
    expect(screen.getByText("3 banned users")).toBeInTheDocument();
  });
});
