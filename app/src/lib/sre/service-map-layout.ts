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
  const graph = new dagre.graphlib.Graph();
  graph.setGraph({ rankdir: direction, nodesep: direction === "LR" ? 32 : 16, ranksep: direction === "LR" ? 96 : 56, marginx: 16, marginy: 16 });
  graph.setDefaultEdgeLabel(() => ({}));
  for (const id of nodeIds) graph.setNode(id, { width: SERVICE_NODE_WIDTH, height: SERVICE_NODE_HEIGHT });
  for (const edge of edges) graph.setEdge(edge.source, edge.target);
  dagre.layout(graph);

  return new Map(
    nodeIds.map((id) => {
      const { x, y } = graph.node(id);
      return [id, { x: x - SERVICE_NODE_WIDTH / 2, y: y - SERVICE_NODE_HEIGHT / 2 }];
    }),
  );
}
