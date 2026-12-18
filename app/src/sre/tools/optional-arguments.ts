import type { ToolSet } from "ai";

/**
 * Sends tools as non-strict on OpenAI and Azure. Their Responses API treats a function tool as strict unless told
 * otherwise, and a strict schema makes every optional argument required, so the model fills filters nobody asked for
 * (an incident number, a `since` of now) and lists come back empty. Other providers get the tools unchanged: some
 * warn on any `strict` flag.
 */
export function withOptionalArguments<T extends ToolSet>(tools: T): T {
  // Same default as getAIProvider; read directly so the many specs that mock ai-provider need no change.
  const provider = (process.env.AI_PROVIDER?.trim() || "openai").toLowerCase();
  if (provider !== "openai" && provider !== "azure") return tools;
  return Object.fromEntries(Object.entries(tools).map(([name, tool]) => [name, { ...tool, strict: false }])) as T;
}
