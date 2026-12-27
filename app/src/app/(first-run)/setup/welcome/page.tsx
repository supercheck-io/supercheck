import { MemberWelcome } from "@/components/first-run/member-welcome";
import { getMemberFirstScreen } from "@/lib/first-run/member-first-screen";
import { safeErrorFields } from "@/lib/log-safe-error";
import { getCurrentProjectContext } from "@/lib/project-context";
import { getCurrentUser } from "@/lib/session";

export default async function SetupWelcomePage() {
  const [user, project] = await Promise.all([getCurrentUser(), getCurrentProjectContext()]);
  // A failed read only skips the screen: it must not keep a new person out of the app.
  const screen = user
    ? await getMemberFirstScreen(user.id, project).catch((error) => {
        console.error("Error reading the first screen:", safeErrorFields(error));
        return null;
      })
    : null;
  return <MemberWelcome screen={screen} />;
}
