import { useSyncExternalStore } from "react";

import { deleteSecure, readSecure, writeSecure } from "@/lib/secure-store";

export type Session = { cookie: { name: string; value: string }; deviceId: string };

/** What this phone remembers besides the session. Alert settings live on the server. */
export type Preferences = { projectId: string | null; confirmIdentity: boolean; askedForAlerts: boolean; noOnCall: boolean };

type State = { session: Session | null; preferences: Preferences; endedByServer: boolean };

const SESSION_KEY = "supercheck.session";
const PREFERENCES_KEY = "supercheck.preferences";
const DEFAULTS: Preferences = { projectId: null, confirmIdentity: false, askedForAlerts: false, noOnCall: false };

let state: State = {
  session: readSecure<Session>(SESSION_KEY),
  preferences: { ...DEFAULTS, ...readSecure<Partial<Preferences>>(PREFERENCES_KEY) },
  endedByServer: false,
};
const listeners = new Set<() => void>();

function set(next: Partial<State>) {
  state = { ...state, ...next };
  listeners.forEach((listener) => listener());
}

export const getSession = () => state.session;
export const getPreferences = () => state.preferences;

export function startSession(session: Session) {
  writeSecure(SESSION_KEY, session);
  set({ session, endedByServer: false });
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
