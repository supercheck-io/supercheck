import { createHash } from "node:crypto";

const EXPO_PUSH_API = "https://exp.host/--/api/v2/push";
/** Expo's limits per request. */
export const MESSAGES_PER_REQUEST = 100;
const RECEIPTS_PER_REQUEST = 1000;
const TIMEOUT_MS = 15_000;

type AlertSound = "default" | "page_alarm.wav";

/** The fields of an Expo push message this server uses. */
export type PushMessage = {
  to: string;
  title: string;
  body: string;
  data: Record<string, string>;
  /** Seconds an undelivered message is kept: an old outage must not ring a phone that was switched off. */
  ttl: number;
  priority: "high" | "normal";
  /** The alarm is a file in the app. Android takes the sound from the channel instead. */
  sound?: AlertSound | { critical: true; name: AlertSound; volume: number };
  interruptionLevel: "critical" | "time-sensitive" | "active" | "passive";
  /** Android; the app creates these channels. An unknown channel would hide the notification. */
  channelId: "page" | "urgent" | "alerts" | "quiet";
  /** The buttons, which the app knows. `still_working`: "Still on it" and "Open incident". */
  categoryId?: "incident" | "still_working";
  /** The same id replaces a notification instead of adding one, so a repeated send never shows twice. */
  collapseId: string;
  tag: string;
  threadId: string;
};

/** A ticket per message, in order. `gone`: the app was removed from the phone, or notifications were reset. */
export type PushTicket = { ok: true; id: string } | { ok: false; code: string; gone: boolean };

async function post<T>(path: "send" | "getReceipts", body: unknown): Promise<T> {
  const token = process.env.EXPO_ACCESS_TOKEN?.trim();
  const response = await fetch(`${EXPO_PUSH_API}/${path}`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const result = (await response.json().catch(() => null)) as { data?: T; errors?: Array<{ code?: string }> } | null;
  // Only the code: Expo's messages can repeat a push token.
  if (!response.ok || !result?.data) throw new Error(`Expo push ${path} failed: ${result?.errors?.[0]?.code ?? response.status}`);
  return result.data;
}

/** The request with this message failed after an earlier one was accepted. */
export const UNREACHABLE = "Unreachable";

type RawResult = { status: "ok" | "error"; id?: string; details?: { error?: string } };

const failure = (raw: RawResult | undefined) => {
  const code = raw?.details?.error ?? "Unknown";
  return { ok: false as const, code, gone: code === "DeviceNotRegistered" };
};

export async function sendPushMessages(messages: PushMessage[]): Promise<PushTicket[]> {
  const tickets: PushTicket[] = [];
  for (let at = 0; at < messages.length; at += MESSAGES_PER_REQUEST) {
    const batch = messages.slice(at, at + MESSAGES_PER_REQUEST);
    let results: RawResult[];
    try {
      results = await post<RawResult[]>("send", batch);
    } catch (error) {
      if (!tickets.length) throw error;
      // Earlier requests were accepted: the caller must hear that, or a retry rings those phones again.
      tickets.push(...messages.slice(at).map(() => ({ ok: false as const, code: UNREACHABLE, gone: false })));
      break;
    }
    tickets.push(...batch.map((_, i) => (results[i]?.status === "ok" && results[i].id ? { ok: true as const, id: results[i].id } : failure(results[i]))));
  }
  return tickets;
}

/** What Apple and Google said about each ticket. A ticket without a receipt yet is left out. */
export async function getPushReceipts(ticketIds: string[]): Promise<Map<string, { ok: true } | { ok: false; code: string; gone: boolean }>> {
  const receipts = new Map<string, { ok: true } | { ok: false; code: string; gone: boolean }>();
  for (let at = 0; at < ticketIds.length; at += RECEIPTS_PER_REQUEST) {
    const results = await post<Record<string, RawResult>>("getReceipts", { ids: ticketIds.slice(at, at + RECEIPTS_PER_REQUEST) });
    for (const [id, raw] of Object.entries(results)) receipts.set(id, raw.status === "ok" ? { ok: true } : failure(raw));
  }
  return receipts;
}

/** Tells a phone's tokens apart without keeping the token itself in the queue. */
export const pushTokenHash = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 16);
