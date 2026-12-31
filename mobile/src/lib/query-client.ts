import { focusManager, onlineManager, QueryCache, QueryClient, type DefaultOptions } from "@tanstack/react-query";
import * as Network from "expo-network";
import { AppState, Platform } from "react-native";

import { ApiError } from "@/lib/api";

export function createQueryClient(defaultOptions: DefaultOptions) {
  const client: QueryClient = new QueryClient({
    defaultOptions,
    queryCache: new QueryCache({
      onError: (error, { queryKey }) => {
        // Refused: this person may have been removed from the project, and the account says which ones are left. By status, since the server sends no code with it. Never for the account itself, or it would ask without end.
        if (error instanceof ApiError && error.status === 403 && queryKey[0] !== "me") void client.invalidateQueries({ queryKey: ["me"] }, { cancelRefetch: false });
      },
    }),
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
