/** The keychain, in memory. */
jest.mock("expo-secure-store", () => {
  const store = new Map<string, string>();
  return {
    AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    deleteItemAsync: async (key: string) => void store.delete(key),
  };
});
// No test may reach a network.
globalThis.fetch = jest.fn(() => Promise.reject(new Error("fetch is not mocked"))) as unknown as typeof fetch;
