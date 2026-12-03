import dagre from "@dagrejs/dagre";

export const SERVICE_NODE_WIDTH = 224;
export const SERVICE_NODE_HEIGHT = 76;

export type ServiceMapDirection = "LR" | "TB";

/**
 * Layered layout: a dependency sits after (right of, or below) the services that depend on it.
 * Returns the top-left position of each node, which is what React Flow expects.
 */
export function layoutServiceMap(
  nodeIds: string[],
  edges: Array<{ source: string; target: string }>,
  direction: ServiceMapDirection = "LR",
): Map<string, { x: number; y: number }> {
  // Services with no dependencies would all share one dagre rank (a tall column or a long row): grid them,
  // below the connected graph.
  const linked = new Set(edges.flatMap((e) => [e.source, e.target]));
  const connected = nodeIds.filter((id) => linked.has(id));
  const isolated = nodeIds.filter((id) => !linked.has(id));
  const positions = new Map<string, { x: number; y: number }>();
  if (connected.length > 0) {
    const graph = new dagre.graphlib.Graph();
    graph.setGraph({ rankdir: direction, nodesep: direction === "LR" ? 32 : 16, ranksep: direction === "LR" ? 96 : 56, marginx: 16, marginy: 16 });
    graph.setDefaultEdgeLabel(() => ({}));
    for (const id of connected) graph.setNode(id, { width: SERVICE_NODE_WIDTH, height: SERVICE_NODE_HEIGHT });
    for (const edge of edges) graph.setEdge(edge.source, edge.target);
    dagre.layout(graph);
    for (const id of connected) {
      const { x, y } = graph.node(id);
      positions.set(id, { x: x - SERVICE_NODE_WIDTH / 2, y: y - SERVICE_NODE_HEIGHT / 2 });
    }
  }
  const top = connected.length > 0 ? Math.max(...[...positions.values()].map((p) => p.y)) + SERVICE_NODE_HEIGHT + 56 : 16;
  const cols = direction === "TB" ? Math.min(2, isolated.length) : Math.ceil(Math.sqrt(isolated.length));
  isolated.forEach((id, i) => {
    positions.set(id, { x: 16 + (i % cols) * (SERVICE_NODE_WIDTH + 32), y: top + Math.floor(i / cols) * (SERVICE_NODE_HEIGHT + 32) });
  });
  return positions;
}
