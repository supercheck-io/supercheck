/** Copilot proposals in a reply: tool names, and the action ids kept with the reply so its cards survive a reload. */
export const SRE_ACTIONS_ATTACHMENT = "copilot_actions";
export const PROPOSE_TOOL_PREFIX = "propose_";
/** Outcome of a proposal cancelled by regenerating its reply. Not final: a regeneration that produces nothing gives it back. */
export const REPLACED_ACTION_OUTCOME = "Replaced by a regenerated reply. Nothing was changed.";
/** Text saved for a reply that only proposes an action. */
export const ACTION_ONLY_REPLY = "Review the proposed change below. Nothing changes until you confirm it.";
const MAX_ACTIONS = 5;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isProposeTool = (name: string) => name.startsWith(PROPOSE_TOOL_PREFIX);

/** Action ids from a reply's propose_* tool results (AI SDK UI parts on the server, assistant-ui parts in the browser). */
export function extractActionIds(parts: unknown): string[] {
  if (!Array.isArray(parts)) return [];
  const ids: string[] = [];
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    const record = part as Record<string, unknown>;
    const type = typeof record.type === "string" ? record.type : "";
    const tool = type === "tool-call" || type === "dynamic-tool" ? record.toolName : type.startsWith("tool-") ? type.slice(5) : undefined;
    if (typeof tool !== "string" || !isProposeTool(tool)) continue;
    const output = (record.output ?? record.result) as Record<string, unknown> | undefined;
    if (output && typeof output.actionId === "string" && UUID.test(output.actionId)) ids.push(output.actionId);
  }
  return parseActionIds(ids);
}

/** Validated ids from untrusted JSON (a stored attachment or message metadata). */
export function parseActionIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id): id is string => typeof id === "string" && UUID.test(id)))].slice(0, MAX_ACTIONS);
}

export function actionIdsFromAttachments(attachments: Record<string, unknown>[] | null | undefined): string[] {
  return parseActionIds(attachments?.find((item) => item.type === SRE_ACTIONS_ATTACHMENT)?.ids);
}
