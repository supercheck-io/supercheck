import { redirect } from "next/navigation";

import { withNextPath } from "@/lib/auth/safe-next-path";
import { getCachedAuthSession } from "@/lib/session-cache";

/** Sends a signed-out person to sign in and back to `path`. Each page calls it: a layout does not know the page's own address. */
export async function requireSignIn(path: string) {
  if (!(await getCachedAuthSession())) redirect(withNextPath("/sign-in?from=notification", path));
}
