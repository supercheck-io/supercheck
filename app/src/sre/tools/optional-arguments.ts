import type { ToolSet } from "ai";

/**
 * Sends every tool as non-strict. OpenAI's Responses API treats a function tool as strict unless told otherwise,
 * and a strict schema makes every optional argument required, so the model fills filters nobody asked for
 * (an incident number, a `since` of now) and lists come back empty. Other providers ignore the flag.
 */
export function withOptionalArguments<T extends ToolSet>(tools: T): T {
  return Object.fromEntries(Object.entries(tools).map(([name, tool]) => [name, { ...tool, strict: false }])) as T;
}
