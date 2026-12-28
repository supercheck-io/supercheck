import { lookupBounded } from "@/lib/sre/connectors/endpoint-policy";
import { validateMonitorTargetAddress } from "@/lib/monitor-target-policy";
import { validateMonitorConfiguration } from "@/lib/monitor-validation";

/** Why this address cannot be watched, in words for the form; null when it can. Saves nothing. */
export async function addressProblem(url: string): Promise<string | null> {
  const config = { enableSslCheck: url.startsWith("https:") };
  const valid = validateMonitorConfiguration({ type: "website", target: url, config, incomingConfig: config, incomingTarget: url });
  if (!valid.success) return "Enter a full web address, such as https://example.com.";
  const allowed = await validateMonitorTargetAddress({ type: "website", target: url });
  if (!allowed.success) return "This address is on a private network. Enter a page that anyone can open.";

  const hostname = new URL(url).hostname.replace(/^\[|\]$/g, "");
  try {
    await lookupBounded(hostname, AbortSignal.timeout(3_000));
  } catch (error) {
    // Only a definite "no such name": a slow or failing resolver on our side must not read as a typo.
    const cause = (error as { cause?: { code?: unknown } }).cause;
    if (cause?.code === "ENOTFOUND") return `We can't find ${hostname}. Check the spelling.`;
  }
  return null;
}
