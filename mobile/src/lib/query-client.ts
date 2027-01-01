import { focusManager, MutationCache, onlineManager, QueryCache, QueryClient, type DefaultOptions } from "@tanstack/react-query";
import * as Network from "expo-network";
import { AppState, Platform } from "react-native";

import { ApiError } from "@/lib/api";

export function createQueryClient(defaultOptions: DefaultOptions) {
  // Refused: this person may have been removed from the project or have a lower role, and the account says what is left. By status, since the server sends no code with it.
  const checkAccount = (error: Error) => {
    if (error instanceof ApiError && error.status === 403) void client.invalidateQueries({ queryKey: ["me"] }, { cancelRefetch: false });
  };
  const client: QueryClient = new QueryClient({
    defaultOptions,
    // Never for the account itself, or it would ask without end.
    queryCache: new QueryCache({ onError: (error, { queryKey }) => { if (queryKey[0] !== "me") checkAccount(error); } }),
    mutationCache: new MutationCache({ onError: checkAccount }),
  });
  return client;
}

export const queryClient = createQueryClient({
  queries: {
    staleTime: 10_000,
    // An answer from the server will not change by asking again at once; a lost connection might.
    retry: (failures, error) => !(error instanceof ApiError && error.status < 500) && failures < 2,
  },
  // Fail at once without a connection. A queued "Resolve" that runs an hour later would surprise everyone.
  mutations: { networkMode: "always", retry: false },
});

if (Platform.OS !== "web") {
  AppState.addEventListener("change", (status) => focusManager.setFocused(status === "active"));
  onlineManager.setEventListener((setOnline) => {
    const subscription = Network.addNetworkStateListener((state) => setOnline(state.isConnected !== false));
    return () => subscription.remove();
  });
}
