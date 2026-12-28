/** The browser's answer to a sign-in (lib/sign-in.ts) reaches the router too. It is not a screen, and its code belongs in no address. */
export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }): string | null {
  if (!/^(?:supercheck:\/\/|\/)?auth(?:[/?#]|$)/.test(path)) return path;
  return initial ? "/" : null;
}
