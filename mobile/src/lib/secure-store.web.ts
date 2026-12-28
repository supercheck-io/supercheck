/** The browser preview (`npm run web`) has no keychain. Values last as long as the tab. */
export function readSecure<T>(key: string): T | null {
  const value = globalThis.sessionStorage?.getItem(key);
  return value ? (JSON.parse(value) as T) : null;
}

export const writeSecure = (key: string, value: unknown) => globalThis.sessionStorage?.setItem(key, JSON.stringify(value));

export const deleteSecure = async (key: string) => globalThis.sessionStorage?.removeItem(key);
