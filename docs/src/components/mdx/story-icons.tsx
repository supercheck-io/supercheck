import type { ReactElement } from "react";
import Image from "next/image";
import {
  BellRing, Bot, BookOpen, Boxes, CalendarClock, Code, Container, Database, Globe, MousePointerClick, PhoneCall, RadioTower,
  Server, Siren, Smartphone, Sparkles, Tally4, Terminal, User, UserCog, UserPlus, Users, Workflow, Wrench, type LucideIcon,
} from "lucide-react";

const PEOPLE = "text-type-blue";
const YOURS = "text-type-teal";

/** One icon and colour for each name, the same on every page. Parts of Supercheck use the icon they have in the app. */
const ICONS: Record<string, [LucideIcon, string]> = {
  // People
  You: [User, PEOPLE],
  User: [User, PEOPLE],
  Priya: [User, PEOPLE],
  Sam: [User, PEOPLE],
  "Your team": [Users, PEOPLE],
  "Your users": [Users, PEOPLE],
  Subscriber: [Users, PEOPLE],
  "New member": [UserPlus, PEOPLE],
  Admin: [UserCog, PEOPLE],
  Administrator: [UserCog, PEOPLE],
  "Owner or admin": [UserCog, PEOPLE],
  "Organization owner": [UserCog, PEOPLE],
  "Project admins": [UserCog, PEOPLE],
  // What the reader runs
  "Your pipeline": [Workflow, YOURS],
  "Your website": [Globe, YOURS],
  "Your site": [Globe, YOURS],
  "Your app": [Globe, YOURS],
  Browser: [Globe, YOURS],
  "Your API": [Code, YOURS],
  "Your test": [Code, YOURS],
  "Your database": [Database, YOURS],
  "Your job": [CalendarClock, YOURS],
  "Your services": [Boxes, YOURS],
  "Your systems": [Boxes, YOURS],
  "Your tool": [Wrench, YOURS],
  "Your tools": [Wrench, YOURS],
  "Your server": [Server, YOURS],
  "Worker server": [Server, YOURS],
  "Your Docker host": [Container, YOURS],
  CLI: [Terminal, YOURS],
  Authenticator: [Smartphone, YOURS],
  // AI
  Copilot: [Sparkles, "text-ai"],
  "AI tool": [Bot, "text-ai"],
  "Coding agent": [Bot, "text-ai"],
  "Your agent": [Bot, "text-ai"],
  // Parts of Supercheck
  "The check": [Globe, "text-monitor"],
  Alert: [BellRing, "text-communicate"],
  "Your channel": [BellRing, "text-communicate"],
  Incident: [Siren, "text-respond"],
  "Priya's phone": [PhoneCall, "text-respond"],
  "Sam's phone": [PhoneCall, "text-respond"],
  "Status page": [Tally4, "text-statuspage"],
  Window: [Wrench, "text-type-slate"],
  "Your data": [BookOpen, "text-type-slate"],
  "Private Agent": [RadioTower, "text-type-olive"],
  Recorder: [MousePointerClick, "text-automate"],
  Playground: [Code, "text-automate"],
};

/** Decoration next to the name, which is always there as text. */
export function StoryIcon({ name, className = "size-4" }: { name: string; className?: string }): ReactElement {
  if (name === "Supercheck") return <Image unoptimized src="/supercheck-logo.png" alt="" width={20} height={20} className={`${className} shrink-0 rounded-sm`} />;
  const [Icon, colour] = ICONS[name]!;
  return <Icon aria-hidden="true" className={`${className} shrink-0 ${colour}`} />;
}
