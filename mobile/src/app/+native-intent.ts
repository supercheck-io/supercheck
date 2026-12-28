import { keepLink, screenOfLink } from "@/lib/links";
import { getSession } from "@/lib/session";

export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }): string | null {
  // The browser's answer to a sign-in (lib/sign-in.ts) reaches the router too. It is not a screen, and its code belongs in no address.
  if (/^(?:supercheck:\/\/|\/)?auth(?:[/?#]|$)/.test(path)) return initial ? "/" : null;
  const link = screenOfLink(path);
  if (!link) return path;
  if (getSession()) return link as string;
  keepLink(link);
  return "/";
}
