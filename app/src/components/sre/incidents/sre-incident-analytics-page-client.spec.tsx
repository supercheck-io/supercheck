import { fireEvent, render, screen } from "@testing-library/react";

import { SreIncidentAnalyticsPageClient } from "./sre-incident-analytics-page-client";

let mockQuery: Record<string, unknown>;
jest.mock("@/hooks/use-sre", () => ({ useSreIncidentAnalytics: () => mockQuery }));
jest.mock("@/components/sre/incidents/sre-incident-analytics", () => ({
  SreIncidentAnalytics: () => <div data-testid="trends" />,
}));

const refetch = jest.fn();
const query = (overrides: Record<string, unknown>) => ({
  data: undefined,
  error: null,
  isPending: false,
  isFetching: false,
  refetch,
  ...overrides,
});

beforeEach(() => jest.clearAllMocks());

describe("SreIncidentAnalyticsPageClient", () => {
  it("shows the trends once loaded", () => {
    mockQuery = query({ data: { success: true, analytics: {} } });
    render(<SreIncidentAnalyticsPageClient />);
    expect(screen.getByTestId("trends")).toBeInTheDocument();
  });

  it.each([
    ["the request fails", { error: new Error("Failed to fetch") }, "Failed to fetch"],
    ["the action refuses", { data: { success: false, error: "Failed to load incident analytics" } }, "Failed to load incident analytics"],
  ])("offers Try again when %s", (_case, overrides, message) => {
    mockQuery = query(overrides);
    render(<SreIncidentAnalyticsPageClient />);
    expect(screen.getByText(message)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("shows a loading state first", () => {
    mockQuery = query({ isPending: true });
    render(<SreIncidentAnalyticsPageClient />);
    expect(screen.queryByTestId("page-error-state")).not.toBeInTheDocument();
    expect(screen.queryByTestId("trends")).not.toBeInTheDocument();
  });
});
