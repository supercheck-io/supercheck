import { buildServiceMapGraph, incidentTone } from "./service-map-graph";

const service = (id: string) => ({ id, name: id, tier: "2" as const, ownerTeam: null });
const approved = new Date("2026-11-01T00:00:00Z");
const dependency = (
  id: string,
  sourceServiceId: string,
  targetServiceId: string,
  overrides: Partial<{ status: "active" | "stale" | "rejected"; approvedAt: Date | null }> = {},
) => ({ id, sourceServiceId, targetServiceId, status: "active" as const, approvedAt: approved, ...overrides });

describe("buildServiceMapGraph", () => {
  it("keeps only approved, active links between listed services", () => {
    const graph = buildServiceMapGraph({
      services: [service("web"), service("api"), service("db")],
      dependencies: [
        dependency("d1", "web", "api"),
        dependency("d2", "api", "db", { status: "rejected" }),
        dependency("d3", "api", "db", { status: "stale" }),
        dependency("d4", "web", "db", { approvedAt: null }),
        dependency("d5", "api", "archived"),
        dependency("d6", "web", "api"),
      ],
      openIncidents: [],
    });

    expect(graph.edges).toEqual([{ id: "d1", source: "web", target: "api" }]);
    expect(graph.nodes.map((node) => node.id)).toEqual(["web", "api", "db"]);
    expect(graph.nodes.every((node) => node.incident === null)).toBe(true);
  });

  it("marks each service with its most severe open incident and counts the rest", () => {
    const graph = buildServiceMapGraph({
      services: [service("api"), service("db")],
      dependencies: [],
      openIncidents: [
        { id: "i1", incidentNumber: 11, severity: "sev3", primaryServiceId: "api" },
        { id: "i2", incidentNumber: 12, severity: "sev1", primaryServiceId: "api" },
        { id: "i3", incidentNumber: 13, severity: "sev2", primaryServiceId: "api" },
        { id: "i4", incidentNumber: 14, severity: "sev1", primaryServiceId: null },
        { id: "i5", incidentNumber: 15, severity: "sev1", primaryServiceId: "gone" },
      ],
    });

    expect(graph.nodes[0].incident).toEqual({ id: "i2", incidentNumber: 12, severity: "sev1", openCount: 3 });
    expect(graph.nodes[1].incident).toBeNull();
  });
});

describe("incidentTone", () => {
  it("shows critical and high incidents in red and the rest in amber", () => {
    expect(incidentTone("sev1")).toBe("danger");
    expect(incidentTone("sev2")).toBe("danger");
    expect(incidentTone("sev3")).toBe("warning");
    expect(incidentTone("sev4")).toBe("warning");
  });
});
