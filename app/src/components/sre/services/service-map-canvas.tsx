"use client";

import "@xyflow/react/dist/base.css";

import { memo, useMemo, useSyncExternalStore, type FocusEvent } from "react";
import Link from "next/link";
import { useTheme } from "next-themes";
import {
  Background,
  BackgroundVariant,
  Handle,
  MarkerType,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import { Maximize, Minus, Plus } from "lucide-react";

import { Button } from "@/components/ui/button";
import { TableBadge } from "@/components/ui/table-badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { SEVERITY_TONES } from "@/components/sre/incidents/incident-sidebar";
import { TIER_TONES } from "@/components/sre/services/service-style";
import { phoneFocusIds, type ServiceMapGraph, type ServiceMapNode } from "@/lib/sre/service-map-graph";
import {
  layoutServiceMap,
  SERVICE_NODE_HEIGHT,
  SERVICE_NODE_WIDTH,
  type ServiceMapDirection,
} from "@/lib/sre/service-map-layout";
import { cn } from "@/lib/utils";

type ServiceNodeData = ServiceMapNode & { direction: ServiceMapDirection; dependsOn: string[] };
type ServiceFlowNode = Node<ServiceNodeData, "service">;

const HIDDEN_HANDLE = "!pointer-events-none !opacity-0";

function incidentLabel(incident: NonNullable<ServiceMapNode["incident"]>) {
  const more = incident.openCount > 1 ? `, ${incident.openCount - 1} more open` : "";
  return `Open ${incident.severity.toUpperCase()} incident #${incident.incidentNumber}${more}`;
}

const ServiceNode = memo(function ServiceNode({ data }: NodeProps<ServiceFlowNode>) {
  const { fitView, getZoom } = useReactFlow();
  const tone = data.incident ? SEVERITY_TONES[data.incident.severity] : null;
  const vertical = data.direction === "TB";

  // Tabbing to a node outside the visible canvas brings it into view.
  const revealOnFocus = (event: FocusEvent<HTMLAnchorElement>) => {
    const canvas = event.currentTarget.closest(".react-flow")?.getBoundingClientRect();
    const node = event.currentTarget.getBoundingClientRect();
    if (!canvas) return;
    const inside = node.left >= canvas.left && node.right <= canvas.right && node.top >= canvas.top && node.bottom <= canvas.bottom;
    if (!inside) void fitView({ nodes: [{ id: data.id }], maxZoom: getZoom(), minZoom: getZoom(), duration: 200 });
  };

  return (
    <>
      <Handle type="target" position={vertical ? Position.Top : Position.Left} isConnectable={false} className={HIDDEN_HANDLE} />
      <Link
        href={`/services/${data.id}`}
        onFocus={revealOnFocus}
        aria-label={[data.name, `tier ${data.tier}`, data.ownerTeam && `owned by ${data.ownerTeam}`, data.incident && incidentLabel(data.incident), data.dependsOn.length > 0 && `depends on ${data.dependsOn.join(", ")}`]
          .filter(Boolean)
          .join(", ")}
        title={data.incident ? incidentLabel(data.incident) : undefined}
        style={{ width: SERVICE_NODE_WIDTH, height: SERVICE_NODE_HEIGHT }}
        className={cn(
          "flex flex-col justify-center gap-1.5 rounded-lg border bg-card px-3 text-card-foreground shadow-sm transition-colors hover:bg-accent",
          "outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
          tone === "danger" && "border-failure ring-1 ring-failure/40",
          tone === "warning" && "border-warning ring-1 ring-warning/40",
          tone === "slate" && "border-muted-foreground ring-1 ring-muted-foreground/30",
        )}
        data-testid="service-map-node"
      >
        <span className="flex min-w-0 items-center justify-between gap-2">
          <span className="truncate text-sm font-medium">{data.name}</span>
          {data.incident && tone && (
            <TableBadge tone={tone} compact className="h-5 shrink-0 px-1.5 tabular-nums">
              {data.incident.severity.toUpperCase()} #{data.incident.incidentNumber}
              {data.incident.openCount > 1 && ` +${data.incident.openCount - 1}`}
            </TableBadge>
          )}
        </span>
        <span className="flex min-w-0 items-center gap-2">
          <TableBadge tone={TIER_TONES[data.tier]} compact className="h-5 shrink-0 px-1.5">
            Tier {data.tier}
          </TableBadge>
          <span className="truncate text-xs text-muted-foreground">{data.ownerTeam ?? "No owner team"}</span>
        </span>
      </Link>
      <Handle type="source" position={vertical ? Position.Bottom : Position.Right} isConnectable={false} className={HIDDEN_HANDLE} />
    </>
  );
});

const NODE_TYPES = { service: ServiceNode };

function MapControls() {
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  const controls = [
    { label: "Zoom in", icon: Plus, onClick: () => void zoomIn({ duration: 150 }) },
    { label: "Zoom out", icon: Minus, onClick: () => void zoomOut({ duration: 150 }) },
    { label: "Fit to view", icon: Maximize, onClick: () => void fitView({ duration: 200, padding: 0.15 }) },
  ];
  return (
    <Panel position="top-right" className="!m-3 flex flex-col overflow-hidden rounded-md border bg-background shadow-sm">
      {controls.map(({ label, icon: Icon, onClick }) => (
        <Tooltip key={label}>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              aria-label={label}
              onClick={onClick}
              className="size-8 rounded-none border-b last:border-b-0"
            >
              <Icon className="h-4 w-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="left">{label}</TooltipContent>
        </Tooltip>
      ))}
    </Panel>
  );
}

const PHONE_QUERY = "(max-width: 767px)";
const subscribePhone = (onChange: () => void) => {
  const query = window.matchMedia(PHONE_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
};

export function ServiceMapCanvas({ graph }: { graph: ServiceMapGraph }) {
  const { resolvedTheme } = useTheme();
  // The canvas renders only in the browser (dynamic, ssr: false), so the media query is known on first render.
  const phone = useSyncExternalStore(subscribePhone, () => window.matchMedia(PHONE_QUERY).matches, () => false);
  // Narrow screens are taller than wide, so layers run top to bottom there.
  const direction: ServiceMapDirection = phone ? "TB" : "LR";
  const focusIds = useMemo(() => phoneFocusIds(graph), [graph]);

  const { nodes, edges } = useMemo(() => {
    const names = new Map(graph.nodes.map((node) => [node.id, node.name]));
    const dependsOn = (id: string) => graph.edges.filter((edge) => edge.source === id).map((edge) => names.get(edge.target) ?? "");
    const positions = layoutServiceMap(graph.nodes.map((node) => node.id), graph.edges, direction);
    const flowNodes: ServiceFlowNode[] = graph.nodes.map((node) => ({
      id: node.id,
      type: "service",
      position: positions.get(node.id) ?? { x: 0, y: 0 },
      data: { ...node, direction, dependsOn: dependsOn(node.id) },
      width: SERVICE_NODE_WIDTH,
      height: SERVICE_NODE_HEIGHT,
      // React Flow turns pointer events off on non-selectable nodes; the link inside needs them.
      style: { pointerEvents: "all" },
    }));
    const flowEdges: Edge[] = graph.edges.map((edge) => ({
      ...edge,
      markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16, color: "var(--muted-foreground)" },
      style: { stroke: "var(--muted-foreground)", strokeWidth: 1.25 },
    }));
    return { nodes: flowNodes, edges: flowEdges };
  }, [graph, direction]);

  return (
    <ReactFlowProvider>
      <ReactFlow
        // Re-fit when the layout direction flips between phone and desktop widths.
        key={direction}
        nodes={nodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        colorMode={resolvedTheme === "dark" ? "dark" : "light"}
        fitView
        // Desktop shows the whole map. A phone is too narrow for that at a readable size (labels stay at
        // least 11 px at zoom 0.8), so it starts on the worst incident or the entry services; Fit to view shows all.
        fitViewOptions={
          phone && focusIds.length > 0
            ? { nodes: focusIds.map((id) => ({ id })), padding: 0.2, minZoom: 0.8, maxZoom: 1 }
            : { padding: 0.1, maxZoom: 1 }
        }
        // Low enough for Fit to view to show a long chain of services whole.
        minZoom={0.05}
        maxZoom={2}
        nodesDraggable={false}
        nodesConnectable={false}
        nodesFocusable={false}
        edgesFocusable={false}
        elementsSelectable={false}
        zoomOnDoubleClick={false}
        aria-label="Service dependency map"
        className="!bg-transparent"
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1} color="var(--border)" />
        <MapControls />
      </ReactFlow>
    </ReactFlowProvider>
  );
}
