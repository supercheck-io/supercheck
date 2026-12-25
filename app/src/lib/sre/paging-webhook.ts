/** Webhooks with a paging preset or a body template are shaped for one receiver; incident messages never go to them. */
export function isPagingWebhook(type: string, config: Record<string, unknown>) {
  if (type !== "webhook") return false;
  const preset = typeof config.preset === "string" ? config.preset.trim() : "";
  const template = typeof config.bodyTemplate === "string" ? config.bodyTemplate.trim() : "";
  return (preset !== "" && preset !== "custom") || template !== "";
}
