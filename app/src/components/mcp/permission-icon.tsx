import { Eye, Siren, Sparkles } from "lucide-react";
import { MCP_READ_SCOPE, MCP_SRE_SCOPE } from "@/lib/mcp/config";
import { cn } from "@/lib/utils";

const ICONS: Record<string, typeof Eye> = { [MCP_READ_SCOPE]: Eye, [MCP_SRE_SCOPE]: Sparkles };

/** One icon per MCP permission, shared by the approval screen and Connected apps. Violet only for AI SRE. */
export function PermissionIcon({ scope, className }: { scope: string; className?: string }) {
  const Icon = ICONS[scope] ?? Siren;
  return <Icon className={cn("size-3.5 shrink-0", scope === MCP_SRE_SCOPE ? "text-ai" : "text-muted-foreground", className)} aria-hidden="true" />;
}
