import { fireEvent, render, screen } from "@testing-library/react";

import type { ServiceMapGraph } from "@/lib/sre/service-map-graph";

import { ServiceMap } from "./service-map";

const mockRefetch = jest.fn();
let mockQuery: Record<string, unknown> = {};

jest.mock("@/hooks/use-sre", () => ({ useSreServiceMap: () => ({ refetch: mockRefetch, ...mockQuery }) }));
// The real canvas (React Flow) needs browser layout; its logic is covered by the layout and graph specs.
jest.mock("next/dynamic", () => () =>
  function Canvas({ graph }: { graph: ServiceMapGraph }) {
    return <div data-testid="canvas">{graph.nodes.map((node) => node.name).join(",")}</div>;
  },
);

const node = (id: string, name: string) => ({ id, name, tier: "1" as const, ownerTeam: null, incident: null });
const loaded = (graph: ServiceMapGraph) => ({ isPending: false, isFetching: false, data: { success: true, graph } });

describe("ServiceMap", () => {
  beforeEach(() => mockRefetch.mockClear());

  it("shows a loading frame while the map loads", () => {
    mockQuery = { isPending: true, isFetching: true, data: undefined };
    render(<ServiceMap canUpdate={false} />);
    expect(screen.getByTestId("service-map-loading")).toBeInTheDocument();
  });

  it("explains a failed load and retries", () => {
    mockQuery = {
      isPending: false,
      isFetching: false,
      data: { success: false, error: "Insufficient permissions to view services", graph: null },
    };
    render(<ServiceMap canUpdate={false} />);
    expect(screen.getByText("Insufficient permissions to view services")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(mockRefetch).toHaveBeenCalled();
  });

  it("shows the unavailable state when the request itself fails", () => {
    mockQuery = { isPending: false, isFetching: false, data: undefined, error: new Error("network") };
    render(<ServiceMap canUpdate={false} />);
    expect(screen.getByText("Failed to load the service map")).toBeInTheDocument();
  });

  it("shows an empty state when there are no active services", () => {
    mockQuery = loaded({ nodes: [], edges: [] });
    render(<ServiceMap canUpdate />);
    expect(screen.getByText("No active services")).toBeInTheDocument();
  });

  it("draws the services and links editors to a Dependencies tab when there are no dependencies", () => {
    mockQuery = loaded({ nodes: [node("s1", "checkout-api"), node("s2", "payments-db")], edges: [] });
    render(<ServiceMap canUpdate />);
    // SC-458: the services still show on the map, with the hint above it.
    expect(screen.getByTestId("canvas")).toHaveTextContent("checkout-api,payments-db");
    expect(screen.getByText("No dependencies yet.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Add dependencies to checkout-api" })).toHaveAttribute(
      "href",
      "/services/s1?tab=dependencies",
    );
  });

  it("tells viewers who can add dependencies", () => {
    mockQuery = loaded({ nodes: [node("s1", "checkout-api")], edges: [] });
    render(<ServiceMap canUpdate={false} />);
    expect(screen.getByText(/Ask a project editor or administrator/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View checkout-api dependencies" })).toBeInTheDocument();
  });

  it("warns when a refresh fails while showing the previous map", () => {
    mockQuery = {
      ...loaded({ nodes: [node("s1", "checkout-api"), node("s2", "payments-db")], edges: [{ id: "d1", source: "s1", target: "s2" }] }),
      isRefetchError: true,
    };
    render(<ServiceMap canUpdate={false} />);
    expect(screen.getByTestId("canvas")).toBeInTheDocument();
    expect(screen.getByText(/Could not refresh the map/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(mockRefetch).toHaveBeenCalled();
  });

  it("renders the map with a summary and the list as its text alternative", () => {
    mockQuery = loaded({
      nodes: [node("s1", "checkout-api"), node("s2", "payments-db")],
      edges: [{ id: "d1", source: "s1", target: "s2" }],
    });
    render(<ServiceMap canUpdate={false} />);
    expect(screen.getByTestId("canvas")).toHaveTextContent("checkout-api,payments-db");
    expect(screen.getByText(/2 services, 1 dependency/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Use the list" })).toHaveAttribute("href", "/services");
  });
});
