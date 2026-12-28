import * as SecureStore from "expo-secure-store";

const OPTIONS: SecureStore.SecureStoreOptions = {
  // Readable while the phone is locked, so Acknowledge works from the lock screen. Never copied to another device.
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

export function readSecure<T>(key: string): T | null {
  try {
    const value = SecureStore.getItem(key, OPTIONS);
    return value ? (JSON.parse(value) as T) : null;
  } catch {
    // An unreadable entry, for example after a restore, counts as signed out.
    return null;
  }
}

export const writeSecure = (key: string, value: unknown) => SecureStore.setItem(key, JSON.stringify(value), OPTIONS);

export const deleteSecure = (key: string) => SecureStore.deleteItemAsync(key, OPTIONS).catch(() => undefined);
