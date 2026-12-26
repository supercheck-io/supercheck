import { Eye, Pencil, PhoneCall, Settings2, Siren, type LucideIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { listProjects, roleWords } from "@/lib/first-run/role-words";
import type { FirstScreenRole, MemberFirstScreen } from "@/lib/first-run/types";
import { cn } from "@/lib/utils";

export const ROLE_ICONS: Record<FirstScreenRole, LucideIcon> = { org_admin: Settings2, project_admin: Settings2, project_editor: Pencil, project_viewer: Eye };

const firstName = (name: string) => name.trim().split(/\s+/)[0];

/** One fact about someone's access; also used on the invitation page. */
export function AccessRow({ icon: Icon, tone, title, children }: { icon: LucideIcon; tone: string; title: string; children: React.ReactNode }) {
  return (
    <li className="flex items-start gap-3 p-4">
      <Icon className={cn("mt-0.5 size-4 shrink-0", tone)} aria-hidden="true" />
      <div className="min-w-0 space-y-0.5 text-sm">
        <h2 className="font-medium">{title}</h2>
        <p className="break-words text-muted-foreground">{children}</p>
      </div>
    </li>
  );
}

/** A new teammate's first screen: their role, whether they can be woken, and one place to start. */
export function MemberScreen({ screen, onLeave }: { screen: MemberFirstScreen; onLeave: (href: string) => void }) {
  const { role, projects, projectName, organizationName } = screen;
  const viewer = role === "project_viewer";
  const words = roleWords(role, projects);
  const name = firstName(screen.userName);
  // A viewer whose organization role is limited to some projects can open only those.
  const canOpen = projects.length ? listProjects(projects) : "every project";
  const ask = screen.invitedBy ? firstName(screen.invitedBy) : "an organization admin";
  return (
    <div className="mx-auto w-full max-w-lg space-y-6" data-testid="member-screen">
      <div className="space-y-2">
        <h1 className="break-words text-2xl font-semibold tracking-tight sm:text-3xl">
          Welcome to {organizationName}
          {name ? `, ${name}` : ""}
        </h1>
        <p className="text-sm text-muted-foreground">Here is what you can do.</p>
      </div>
      <ul className="divide-y rounded-lg border">
        <AccessRow icon={ROLE_ICONS[role]} tone="text-monitor" title={words.title}>
          {viewer ? `You can open ${canOpen}. To change something, ask ${ask} for another role.` : `You can ${words.can}.`}
        </AccessRow>
        {screen.canBeOnCall ? (
          <AccessRow icon={PhoneCall} tone="text-respond" title="You're not on call yet">
            On call means you are the one we wake when something breaks. Once you are added, we tell you when your shift starts.
          </AccessRow>
        ) : null}
        {viewer ? (
          <AccessRow icon={Siren} tone="text-respond" title="When something breaks">
            Open Incidents to see what is wrong and who is fixing it.
          </AccessRow>
        ) : null}
      </ul>
      <div className={cn("flex flex-col gap-2", viewer && "sm:flex-row")}>
        {viewer ? (
          <>
            <Button size="lg" onClick={() => onLeave("/monitors")}>
              See what&apos;s working
            </Button>
            <Button size="lg" variant="outline" onClick={() => onLeave("/incidents")}>
              Open incidents
            </Button>
          </>
        ) : (
          <Button size="lg" onClick={() => onLeave("/")}>
            <span className="truncate">Open {projectName}</span>
          </Button>
        )}
        <Button size="lg" variant="ghost" onClick={() => onLeave("/")}>
          Skip
        </Button>
      </div>
    </div>
  );
}
