import { sanitizeString } from "@/lib/input-sanitizer";
import type { FormValues } from "./monitor-form";

/** The fields every type asks for up front. The rest sits in Advanced, except the heartbeat schedule. */
const UP_FRONT = new Set<string>([
  "type", "preset", "target", "interval", "portConfig_port", "syntheticConfig_testId",
  "mcpConfig_authType", "mcpConfig_secretKey", "mcpConfig_headerName",
  "aiConfig_secretKey", "aiConfig_noKey", "aiConfig_model",
] satisfies Array<keyof FormValues>);

export const isInAdvanced = (field: string, titleOnTop: boolean) =>
  field === "name" ? !titleOnTop : !UP_FRONT.has(field) && !field.startsWith("heartbeatConfig_");

/** The part of an address that is safe to show: never the path, query or login, which can hold a secret. */
function hostOf(type: FormValues["type"], target: string): string {
  if (type === "ping_host" || type === "port_check") return /[\s/@?#]/.test(target) ? "" : target;
  try {
    return new URL(target).hostname;
  } catch {
    return "";
  }
}

/** The name of a monitor without a title: its host, or its test for a synthetic one. Empty when the API would refuse it. */
export function derivedTitle(type: FormValues["type"], target: string | undefined, testName: string | undefined): string {
  const synthetic = type === "synthetic_test";
  const raw = synthetic ? (testName ?? "") : hostOf(type, (target ?? "").trim());
  const line = raw.replace(/[\x00-\x1f\x7f\u0085\u2028\u2029]+/g, " ");
  const clean = [...sanitizeString(line, { eventHandlers: line.includes("<") })].slice(0, 255).join("").trim();
  // Half a host would be another host.
  return synthetic || clean === raw ? clean : "";
}

/** The only methods whose check sends a body, as in the worker: for the others the body is neither shown nor saved. */
export const sendsBody = (method: string | undefined) => ["POST", "PUT", "PATCH", "DELETE"].includes(method ?? "");

/** Parsed like the form's URL validation, so what validates as https shows the SSL section. */
export function isHttpsTarget(target: unknown): boolean {
  try {
    return new URL(String(target ?? "").trim()).protocol === "https:";
  } catch {
    return false;
  }
}

const isSet = (value: string | undefined) => Boolean(value?.trim());

/** What Advanced holds right now, as one line without any secret, and whether any of it is not the default. */
export function advancedSummary(values: FormValues, titleOnTop: boolean): { text: string; changed: boolean } {
  const parts: string[] = [];
  let changed = false;
  /** A setting with a default is always named; an optional one only while it is set. */
  const always = (text: string, isChanged: boolean) => { parts.push(text); changed ||= isChanged; };
  const when = (set: boolean, text: string) => { if (set) always(text, true); };

  const ai = values.type === "http_request" && values.preset === "ai_endpoint";
  if (ai) {
    const limit = values.aiConfig_timeoutSeconds?.trim() || "60";
    always(`${limit} s limit`, limit !== "60");
    when(!values.aiConfig_noKey && isSet(values.aiConfig_keyHeader), "own key header");
    when(isSet(values.aiConfig_prompt), "own prompt");
    when(isSet(values.aiConfig_expectText), "reply check");
    when(isSet(values.aiConfig_maxTokens), `max ${values.aiConfig_maxTokens?.trim()} tokens`);
    when(isSet(values.aiConfig_firstTokenTimeoutSeconds), "first token limit");
    when(isSet(values.aiConfig_warnFirstTokenMs) || isSet(values.aiConfig_warnTotalTokens), "warning limits");
  } else if (values.type === "http_request" || values.type === "website") {
    const method = values.httpConfig_method || "GET";
    const codes = values.httpConfig_expectedStatusCodes?.trim() || "200-299";
    const range = /^([1-5])00-(?:\1)99$/.exec(codes);
    if (values.type === "http_request") always(method, method !== "GET");
    always(`expects ${range ? `any ${range[1]}xx` : codes}`, codes !== "200-299");
    // As it is saved: an http:// address has no certificate to check.
    const ssl = Boolean(values.websiteConfig_enableSslCheck) && isHttpsTarget(values.target);
    if (values.type === "website") always(`SSL check ${ssl ? "on" : "off"}`, ssl);
    when(isSet(values.httpConfig_headers), "own headers");
    when(values.type === "http_request" && sendsBody(method) && isSet(values.httpConfig_body), "request body");
    when(values.httpConfig_authType === "basic", "basic auth");
    when(values.httpConfig_authType === "bearer", "bearer token");
    when(isSet(values.httpConfig_keywordInBody), "content check");
  } else if (values.type === "port_check") {
    always((values.portConfig_protocol || "tcp").toUpperCase(), values.portConfig_protocol === "udp");
    always(`expects ${values.portConfig_expectClosed ? "a closed" : "an open"} port`, Boolean(values.portConfig_expectClosed));
  } else if (values.type === "mcp_server") {
    const timeout = values.mcpConfig_timeoutSeconds?.trim() || "30";
    const tools = values.mcpConfig_requiredTools?.length ?? 0;
    always(`${timeout} s timeout`, timeout !== "30");
    when(tools > 0, `${tools} required ${tools === 1 ? "tool" : "tools"}`);
    when(isSet(values.mcpConfig_toolName) || isSet(values.mcpConfig_toolArgs) || isSet(values.mcpConfig_toolExpect), "calls a tool");
    when(isSet(values.mcpConfig_slowMs), `slow after ${values.mcpConfig_slowMs?.trim()} ms`);
    when((values.mcpConfig_protocol ?? "auto") !== "auto", `${values.mcpConfig_protocol} protocol`);
  }
  when(!titleOnTop && isSet(values.name), "own title");
  const tags = values.tags?.length ?? 0;
  when(tags > 0, `${tags} ${tags === 1 ? "tag" : "tags"}`);

  const text = parts.join(", ");
  return { text: text.charAt(0).toUpperCase() + text.slice(1), changed };
}
