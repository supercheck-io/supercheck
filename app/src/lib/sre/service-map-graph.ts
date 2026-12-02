import { isMoreSevere, type SreSeverity } from "@/lib/sre/alert-severity";

export type ServiceMapNode = {
  id: string;
  name: string;
  tier: "1" | "2" | "3" | "4";
  ownerTeam: string | null;
  /** The most severe open incident on the service, if any. */
  incident: { id: string; incidentNumber: number; severity: SreSeverity; openCount: number } | null;
};

export type ServiceMapEdge = { id: string; source: string; target: string };

export type ServiceMapGraph = { nodes: ServiceMapNode[]; edges: ServiceMapEdge[] };

type GraphInput = {
  services: Array<Omit<ServiceMapNode, "incident">>;
  dependencies: Array<{
    id: string;
    sourceServiceId: string;
    targetServiceId: string;
    status: "active" | "stale" | "rejected";
    approvedAt: Date | null;
  }>;
  /** Open (unresolved) incidents whose primary service is in this project. */
  openIncidents: Array<{ id: string; incidentNumber: number; severity: SreSeverity; primaryServiceId: string | null }>;
};

/**
 * Nodes are the given services; edges are approved, active "depends on" links between two of them
 * (the same rule incident correlation uses). Stale, rejected and unapproved links are left out.
 */
export function buildServiceMapGraph({ services, dependencies, openIncidents }: GraphInput): ServiceMapGraph {
  const incidents = new Map<string, NonNullable<ServiceMapNode["incident"]>>();
  for (const incident of openIncidents) {
    if (!incident.primaryServiceId) continue;
    const current = incidents.get(incident.primaryServiceId);
    const openCount = (current?.openCount ?? 0) + 1;
    const worst = !current || isMoreSevere(incident.severity, current.severity)
      ? { id: incident.id, incidentNumber: incident.incidentNumber, severity: incident.severity }
      : current;
    incidents.set(incident.primaryServiceId, { ...worst, openCount });
  }

  const ids = new Set(services.map((service) => service.id));
  const seen = new Set<string>();
  const edges: ServiceMapEdge[] = [];
  for (const dependency of dependencies) {
    const key = `${dependency.sourceServiceId}>${dependency.targetServiceId}`;
    if (
      dependency.status !== "active" ||
      !dependency.approvedAt ||
      !ids.has(dependency.sourceServiceId) ||
      !ids.has(dependency.targetServiceId) ||
      seen.has(key)
    ) continue;
    seen.add(key);
    edges.push({ id: dependency.id, source: dependency.sourceServiceId, target: dependency.targetServiceId });
  }

  return {
    nodes: services.map((service) => ({ ...service, incident: incidents.get(service.id) ?? null })),
    edges,
  };
}

/** Services to frame first on a phone: the one with the worst open incident, otherwise the services nothing depends on. */
export function phoneFocusIds(graph: ServiceMapGraph): string[] {
  let worst: ServiceMapNode | null = null;
  for (const node of graph.nodes) {
    if (node.incident && (!worst?.incident || isMoreSevere(node.incident.severity, worst.incident.severity))) worst = node;
  }
  if (worst) return [worst.id];
  const targets = new Set(graph.edges.map((edge) => edge.target));
  return graph.nodes.filter((node) => !targets.has(node.id)).map((node) => node.id);
}
