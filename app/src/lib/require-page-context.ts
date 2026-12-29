import { redirect } from "next/navigation";
import { withNextPath } from "@/lib/auth/safe-next-path";
import { requireProjectContext, type ProjectAuthContext } from "@/lib/project-context";

/** `requireProjectContext` for a page: a session that ended while the app was open goes to sign-in, not to the error page. */
export async function requirePageContext(path: string): Promise<ProjectAuthContext> {
  try {
    return await requireProjectContext();
  } catch (error) {
    if (error instanceof Error && error.message === "Authentication required") redirect(withNextPath("/sign-in", path));
    throw error;
  }
}
