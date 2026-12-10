import { formatPingAgo } from "./heartbeat-format";

/** How long a state has lasted: "3d 4h", "4h 12m", "12m", "<1m". */
export function formatSpan(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** "20s ago" under a minute, then "5m ago", "8h ago". */
export function formatCheckedAgo(at: Date, now: number): string {
  const seconds = Math.floor((now - at.getTime()) / 1000);
  return seconds < 60 ? `${Math.max(0, seconds)}s ago` : formatPingAgo(at, now);
}

/** "Down since 10:42" when the change was today, with the date when it was earlier. */
export function formatSince(at: Date, now: number): string {
  const sameDay = new Date(now).toDateString() === at.toDateString();
  const time = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return sameDay ? time : `${at.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, ${time}`;
}
