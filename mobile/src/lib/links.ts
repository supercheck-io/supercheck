import type { Href } from "expo-router";

import { lastServer } from "@/lib/session";

const KINDS = { incidents: "incident", monitors: "monitor", "notification-monitor": "monitor", runs: "run", "notification-run": "run" } as const;
export type LinkKind = (typeof KINDS)[keyof typeof KINDS];

const LINK = /^\/(incidents|monitors|notification-monitor|runs|notification-run)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?(?:[?#]|$)/i;

/** The screen for an address of the web app, or null when the app has none. The link names no project, so `/open` looks it up first. */
export function screenOfLink(url: string): Href | null {
  const path = url.replace(/^(?:https?:\/\/[^/?#]+|supercheck:\/(?=\/))/i, "");
  if (/^\/on-call\/?(?:[?#]|$)/.test(path)) return "/on-call";
  const [, page, id] = LINK.exec(path) ?? [];
  return page && id ? `/open/${KINDS[page.toLowerCase() as keyof typeof KINDS]}/${id.toLowerCase()}` : null;
}

let kept: { link: Href; server: string } | null = null;

/** For after the sign-in: the router drops a screen that a signed-out person cannot see. `server`: the one the link is about. */
export function keepLink(link: Href, server = lastServer()) {
  kept = { link, server };
}

/** Null for a link of another server than the one signed in to: it means nothing there. */
export function takeLink(): Href | null {
  const link = kept?.server === lastServer() ? kept.link : null;
  kept = null;
  return link;
}
