import { layoutServiceMap, SERVICE_NODE_HEIGHT, SERVICE_NODE_WIDTH } from "./service-map-layout";

const overlaps = (a: { x: number; y: number }, b: { x: number; y: number }) =>
  Math.abs(a.x - b.x) < SERVICE_NODE_WIDTH && Math.abs(a.y - b.y) < SERVICE_NODE_HEIGHT;

describe("layoutServiceMap", () => {
  const edges = [
    { source: "web", target: "api" },
    { source: "api", target: "db" },
    { source: "api", target: "cache" },
  ];

  it("places a dependency to the right of the service that depends on it", () => {
    const positions = layoutServiceMap(["web", "api", "db", "cache"], edges, "LR");
    expect(positions.get("web")!.x).toBeLessThan(positions.get("api")!.x);
    expect(positions.get("api")!.x).toBeLessThan(positions.get("db")!.x);
    expect(positions.get("db")!.x).toBe(positions.get("cache")!.x);
  });

  it("stacks layers vertically for the top-to-bottom direction", () => {
    const positions = layoutServiceMap(["web", "api", "db"], edges.slice(0, 2), "TB");
    expect(positions.get("web")!.y).toBeLessThan(positions.get("api")!.y);
    expect(positions.get("api")!.y).toBeLessThan(positions.get("db")!.y);
  });

  it("gives every node a position without overlaps, including isolated services and cycles", () => {
    const ids = ["a", "b", "c", "lonely"];
    const positions = layoutServiceMap(ids, [{ source: "a", target: "b" }, { source: "b", target: "c" }, { source: "c", target: "a" }]);
    expect([...positions.keys()].sort()).toEqual([...ids].sort());
    const placed = [...positions.values()];
    for (let i = 0; i < placed.length; i += 1) {
      for (let j = i + 1; j < placed.length; j += 1) expect(overlaps(placed[i], placed[j])).toBe(false);
    }
  });

  it("returns an empty layout for no services", () => {
    expect(layoutServiceMap([], []).size).toBe(0);
  });

  it("lays out services with no dependencies as a grid, not one long column or row (SC-458)", () => {
    const ids = ["a", "b", "c", "d", "e", "f", "g", "h"];
    const wide = layoutServiceMap(ids, [], "LR");
    expect(new Set([...wide.values()].map((p) => p.x)).size).toBe(3);
    expect(new Set([...wide.values()].map((p) => p.y)).size).toBe(3);
    const phone = layoutServiceMap(ids, [], "TB");
    expect(new Set([...phone.values()].map((p) => p.x)).size).toBe(2);
    const placed = [...wide.values()];
    expect(placed.some((p, i) => placed.some((q, j) => i !== j && overlaps(p, q)))).toBe(false);
  });

  it("grids isolated services below the graph when only some services have dependencies", () => {
    const ids = ["web", "api", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9"];
    const positions = layoutServiceMap(ids, [{ source: "web", target: "api" }], "LR");
    const isolated = ids.slice(2).map((id) => positions.get(id)!);
    expect(new Set(isolated.map((p) => p.x)).size).toBe(3);
    const graphBottom = Math.max(positions.get("web")!.y, positions.get("api")!.y) + SERVICE_NODE_HEIGHT;
    expect(isolated.every((p) => p.y >= graphBottom)).toBe(true);
    const placed = [...positions.values()];
    expect(placed.some((p, i) => placed.some((q, j) => i !== j && overlaps(p, q)))).toBe(false);
  });
});
