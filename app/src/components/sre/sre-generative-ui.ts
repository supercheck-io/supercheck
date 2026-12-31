export type SreQuickReply = {
  label: string;
  prompt: string;
  intent?: "prompt" | "check" | "chart";
  disableLiveConnectors?: boolean;
};

export function formatCopilotError(error: unknown) {
  const rawMessage =
    error instanceof Error ? error.message : String(error ?? "");
  const trimmed = rawMessage.trim();

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "error" in parsed &&
      typeof parsed.error === "string"
    ) {
      return parsed.error;
    }
  } catch {
    // Fall back to the raw runtime message below.
  }

  // The AI SDK repeats the unreadable answer in its message, for example a proxy's error page.
  if (/^(JSON parsing failed|Type validation failed)/.test(trimmed)) return "Copilot sent an answer that could not be read. Try again.";
  return trimmed || "Copilot chat failed";
}

export function getQuickRepliesForAssistantText(
  content: string,
): SreQuickReply[] {
  const normalized = content.toLowerCase();
  const replies: SreQuickReply[] = [];
  const reportsMissingEvidence =
    /(?:no|without|missing|unavailable|insufficient)\s+(?:supporting\s+)?evidence|evidence\s+(?:is\s+)?(?:missing|unavailable|insufficient)/i.test(
      content,
    );
  // Markdown list ordinals describe presentation, not observations. Strip them
  // before looking for a numeric series so a three-step checklist does not
  // incorrectly offer chart rendering.
  // Incident numbers (#12, INC-12) are names, not values.
  const numericContent = content.replace(/^\s*\d+[.)]\s+/gm, "").replace(/(?:\bINC-|#)\d+/gi, "");
  const numericValues =
    numericContent.match(/(?:^|[^\p{L}\p{N}_])[-+]?\d+(?:\.\d+)?%?/gu) ?? [];
  // Only Copilot's own lookups failing (Markdown emphasis removed first): an answer that reports failed runs or down monitors is not a failed check.
  // The user's own product can have an integration that failed, so that word needs a lookup after it.
  const reportsFailedCheck =
    /could not complete the read-only check|\bthe (?:read-only )?check could not run\b|\b(?:connector|integration(?=\s+(?:search|query|lookup|request|call|check)\b)|tool|copilot|query|search|lookup|evidence|loki|grafana|datadog|prometheus)\s+(?:(?:search|query|lookup|request|call|check|tool)\s+)?(?:has\s+|was\s+|is\s+)?(?:errored|failed|timed out|unavailable|blocked|not available|could not run)\b|(?:error|failure)\s+(?:occurred|while|during)/i.test(
      content.replace(/[*_`~]/g, ""),
    );

  if (reportsFailedCheck) {
    replies.push(
      {
        label: "Retry read-only check",
        intent: "check",
        prompt:
          "Retry the read-only check. If it still fails, summarize the likely dependency or permission blocker.",
      },
      {
        label: "Try without integrations",
        intent: "check",
        prompt:
          "Continue without live integrations using conversation text and any available saved evidence.",
        disableLiveConnectors: true,
      },
    );
  }

  if (
    !reportsMissingEvidence &&
    /(evidence|investigat|root cause|hypothesis|theory)/.test(
      normalized,
    )
  ) {
    replies.push(
      {
        label: "Show evidence",
        intent: "prompt",
        prompt:
          "Show the supporting evidence and confidence for each hypothesis. Prefer tables and charts for numeric data.",
      },
      {
        label: "Check hypothesis",
        intent: "check",
        prompt:
          "Compare the leading hypothesis with the available evidence and list the read-only checks that would confirm or rule it out. Do not suggest remediation actions.",
      },
    );
  }

  if (
    numericValues.length >= 2 &&
    /(metric|latency|error rate|memory|cpu|throughput|duration|p95|p99)/.test(
      normalized,
    )
  ) {
    replies.push({
      label: "Render chart",
      intent: "chart",
      prompt:
        "If numeric series are present, render them as an inline chart using the supported chart JSON block.",
    });
  }

  return replies.slice(0, 3);
}
