import * as WebBrowser from "expo-web-browser";

import { keepLink, screenOfLink } from "@/lib/links";
import { getSession, serverOf } from "@/lib/session";

export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }): string | null {
  // The browser's answer to a sign-in (lib/sign-in.ts) reaches the router too. It is not a screen, and its code belongs in no address.
  if (/^(?:supercheck:\/\/|\/)?auth(?:[/?#]|$)/.test(path)) return initial ? "/" : null;
  const link = screenOfLink(path);
  if (!link) return path;
  const session = getSession();
  // A link of another server than the one signed in to means nothing there.
  if (session && /^https?:/i.test(path) && !path.toLowerCase().startsWith(`${serverOf(session)}/`)) {
    void WebBrowser.openBrowserAsync(path).catch(() => undefined);
    return initial ? "/" : null;
  }
  if (session) return link as string;
  keepLink(link, /^https?:\/\/[^/?#]+/i.exec(path)?.[0].toLowerCase());
  return "/";
}
