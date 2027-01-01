import { useSyncExternalStore } from "react";

import { SERVER_URL } from "@/lib/config";
import { deleteSecure, readSecure, writeSecure } from "@/lib/secure-store";

/** `server`: where it was given, and the only place it may go. Missing in a session from before the app knew more than one. */
export type Session = { cookie: { name: string; value: string }; deviceId: string; server?: string };

/** What this phone remembers besides the session. Alert settings live on the server. */
export type Preferences = { projectId: string | null; confirmIdentity: boolean; askedForAlerts: boolean; noOnCall: boolean };

/** `ownServer`: the one of the last sign-in, kept for the next. Null when that was not on a server of their own. */
type State = { session: Session | null; preferences: Preferences; endedByServer: boolean; ownServer: string | null };

const SESSION_KEY = "supercheck.session";
const PREFERENCES_KEY = "supercheck.preferences";
const OWN_SERVER_KEY = "supercheck.server";
const DEFAULTS: Preferences = { projectId: null, confirmIdentity: false, askedForAlerts: false, noOnCall: false };

let state: State = {
  session: readSecure<Session>(SESSION_KEY),
  preferences: { ...DEFAULTS, ...readSecure<Partial<Preferences>>(PREFERENCES_KEY) },
  endedByServer: false,
  ownServer: readSecure<string>(OWN_SERVER_KEY),
};
const listeners = new Set<() => void>();

function set(next: Partial<State>) {
  state = { ...state, ...next };
  listeners.forEach((listener) => listener());
}

export const getSession = () => state.session;
export const serverOf = (session: Session | null) => session?.server ?? SERVER_URL;
/** The server of the last sign-in, also after it ended. */
export const lastServer = () => state.ownServer ?? SERVER_URL;
export const getPreferences = () => state.preferences;

export function startSession(session: Session) {
  const ownServer = serverOf(session) === SERVER_URL ? null : serverOf(session);
  writeSecure(SESSION_KEY, session);
  if (ownServer) writeSecure(OWN_SERVER_KEY, ownServer);
  else void deleteSecure(OWN_SERVER_KEY);
  set({ session, endedByServer: false, ownServer });
}

/** Forgets the session on this phone. `endedByServer`: the server no longer accepts it. */
export async function endSession({ endedByServer = false } = {}) {
  if (!state.session) return;
  set({ session: null, preferences: DEFAULTS, endedByServer });
  await Promise.all([deleteSecure(SESSION_KEY), deleteSecure(PREFERENCES_KEY)]);
}

export function setPreferences(change: Partial<Preferences>) {
  const preferences = { ...state.preferences, ...change };
  writeSecure(PREFERENCES_KEY, preferences);
  set({ preferences });
}

export const useSession = () =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
    () => state,
  );
