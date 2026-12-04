import {
  ArrowLeftRight, BrainCircuit, Braces, ChevronsLeftRightEllipsis, EthernetPort, FileText, FolderOpen, HeartPulse, KeyRound, LaptopMinimal, Lock, Plug, UserPlus,
  type LucideIcon,
} from "lucide-react";

/**
 * Single registry for the colour of a TYPE (test, monitor, job, variable, AI SRE setup, admin setup).
 * Areas (nav-areas.ts) say where you are; types say what a thing is. Every surface (sidebar, the Create menu,
 * Cmd+K, tables, pickers, dialogs) reads the tone from here, never an ad-hoc palette class.
 * Tests and monitors reuse the five original colours on purpose (API test and HTTP monitor are both teal).
 * Brand marks (Playwright, k6, Chrome) keep their own colours; their type tone tints the chip and text around them.
 */
export const TYPE_TONES = ["sky", "teal", "cyan", "blue", "purple", "indigo", "violet", "cobalt", "slate", "zinc", "stone", "lime", "clay", "olive", "aqua", "orchid", "fuchsia", "rose"] as const;
export type TypeTone = (typeof TYPE_TONES)[number];

export const TYPE_TONE = {
  test: { browser: "sky", api: "teal", database: "cyan", custom: "blue", performance: "purple", agent: "purple" },
  // Monitors never repeat a tone, and none uses blue (the Monitors area colour).
  monitor: { http_request: "aqua", website: "cyan", ping_host: "sky", port_check: "teal", synthetic_test: "purple", mcp_server: "orchid", ai_endpoint: "fuchsia", heartbeat: "rose" },
  // A job runs a test engine, so it shares the tone of that test type.
  job: { playwright: "sky", k6: "purple" },
  variable: { variable: "stone", secret: "violet", file: "indigo" },
  sre: { service: "cobalt", integration: "clay", privateAgent: "olive" },
  admin: { project: "slate", member: "lime", cliToken: "zinc" },
} as const satisfies Record<string, Record<string, TypeTone>>;

/** Icon of each monitor type (Synthetic uses the Playwright logo, set where it renders). Read it everywhere a monitor type is shown. */
export const MONITOR_ICON = {
  http_request: ArrowLeftRight,
  website: LaptopMinimal,
  ping_host: ChevronsLeftRightEllipsis,
  port_check: EthernetPort,
  mcp_server: Plug,
  ai_endpoint: BrainCircuit,
  heartbeat: HeartPulse,
} as const satisfies Record<string, LucideIcon>;

type Group = keyof typeof TYPE_TONE;
type Key<G extends Group> = keyof (typeof TYPE_TONE)[G] & string;

// Static class strings so Tailwind can see them.
export const TYPE_TEXT: Record<TypeTone, string> = {
  sky: "text-type-sky",
  teal: "text-type-teal",
  cyan: "text-type-cyan",
  blue: "text-type-blue",
  purple: "text-type-purple",
  indigo: "text-type-indigo",
  violet: "text-type-violet",
  cobalt: "text-type-cobalt",
  slate: "text-type-slate",
  zinc: "text-type-zinc",
  stone: "text-type-stone",
  lime: "text-type-lime",
  clay: "text-type-clay",
  olive: "text-type-olive",
  aqua: "text-type-aqua",
  orchid: "text-type-orchid",
  fuchsia: "text-type-fuchsia",
  rose: "text-type-rose",
};

/** Same colour with `!`, for sidebar and command items whose button sets the svg colour. */
export const TYPE_TEXT_FORCE: Record<TypeTone, string> = {
  sky: "!text-type-sky",
  teal: "!text-type-teal",
  cyan: "!text-type-cyan",
  blue: "!text-type-blue",
  purple: "!text-type-purple",
  indigo: "!text-type-indigo",
  violet: "!text-type-violet",
  cobalt: "!text-type-cobalt",
  slate: "!text-type-slate",
  zinc: "!text-type-zinc",
  stone: "!text-type-stone",
  lime: "!text-type-lime",
  clay: "!text-type-clay",
  olive: "!text-type-olive",
  aqua: "!text-type-aqua",
  orchid: "!text-type-orchid",
  fuchsia: "!text-type-fuchsia",
  rose: "!text-type-rose",
};

/** Tinted square for IconChip (same 10% fill as the area chips). */
export const TYPE_CHIP: Record<TypeTone, string> = {
  sky: "bg-type-sky/10 text-type-sky",
  teal: "bg-type-teal/10 text-type-teal",
  cyan: "bg-type-cyan/10 text-type-cyan",
  blue: "bg-type-blue/10 text-type-blue",
  purple: "bg-type-purple/10 text-type-purple",
  indigo: "bg-type-indigo/10 text-type-indigo",
  violet: "bg-type-violet/10 text-type-violet",
  cobalt: "bg-type-cobalt/10 text-type-cobalt",
  slate: "bg-type-slate/10 text-type-slate",
  zinc: "bg-type-zinc/10 text-type-zinc",
  stone: "bg-type-stone/10 text-type-stone",
  lime: "bg-type-lime/10 text-type-lime",
  clay: "bg-type-clay/10 text-type-clay",
  olive: "bg-type-olive/10 text-type-olive",
  aqua: "bg-type-aqua/10 text-type-aqua",
  orchid: "bg-type-orchid/10 text-type-orchid",
  fuchsia: "bg-type-fuchsia/10 text-type-fuchsia",
  rose: "bg-type-rose/10 text-type-rose",
};

/** Active sidebar icon colour. */
export const TYPE_ACTIVE_ICON: Record<TypeTone, string> = {
  sky: "[&[data-active=true]>svg]:text-type-sky",
  teal: "[&[data-active=true]>svg]:text-type-teal",
  cyan: "[&[data-active=true]>svg]:text-type-cyan",
  blue: "[&[data-active=true]>svg]:text-type-blue",
  purple: "[&[data-active=true]>svg]:text-type-purple",
  indigo: "[&[data-active=true]>svg]:text-type-indigo",
  violet: "[&[data-active=true]>svg]:text-type-violet",
  cobalt: "[&[data-active=true]>svg]:text-type-cobalt",
  slate: "[&[data-active=true]>svg]:text-type-slate",
  zinc: "[&[data-active=true]>svg]:text-type-zinc",
  stone: "[&[data-active=true]>svg]:text-type-stone",
  lime: "[&[data-active=true]>svg]:text-type-lime",
  clay: "[&[data-active=true]>svg]:text-type-clay",
  olive: "[&[data-active=true]>svg]:text-type-olive",
  aqua: "[&[data-active=true]>svg]:text-type-aqua",
  orchid: "[&[data-active=true]>svg]:text-type-orchid",
  fuchsia: "[&[data-active=true]>svg]:text-type-fuchsia",
  rose: "[&[data-active=true]>svg]:text-type-rose",
};

/** Hover border for picker cards. */
export const TYPE_HOVER_BORDER: Record<TypeTone, string> = {
  sky: "hover:border-type-sky/50",
  teal: "hover:border-type-teal/50",
  cyan: "hover:border-type-cyan/50",
  blue: "hover:border-type-blue/50",
  purple: "hover:border-type-purple/50",
  indigo: "hover:border-type-indigo/50",
  violet: "hover:border-type-violet/50",
  cobalt: "hover:border-type-cobalt/50",
  slate: "hover:border-type-slate/50",
  zinc: "hover:border-type-zinc/50",
  stone: "hover:border-type-stone/50",
  lime: "hover:border-type-lime/50",
  clay: "hover:border-type-clay/50",
  olive: "hover:border-type-olive/50",
  aqua: "hover:border-type-aqua/50",
  orchid: "hover:border-type-orchid/50",
  fuchsia: "hover:border-type-fuchsia/50",
  rose: "hover:border-type-rose/50",
};

export const typeTone = <G extends Group>(group: G, key: Key<G>): TypeTone =>
  (TYPE_TONE[group] as Record<string, TypeTone>)[key];
export const typeText = <G extends Group>(group: G, key: Key<G>) => TYPE_TEXT[typeTone(group, key)];
export const typeTextForce = <G extends Group>(group: G, key: Key<G>) => TYPE_TEXT_FORCE[typeTone(group, key)];

/** Icon, label and tone for the types that have no data file of their own. */
export const VARIABLE_TYPES: Record<Key<"variable">, { label: string; icon: LucideIcon; tone: TypeTone }> = {
  variable: { label: "Variable", icon: Braces, tone: TYPE_TONE.variable.variable },
  secret: { label: "Secret", icon: Lock, tone: TYPE_TONE.variable.secret },
  file: { label: "File", icon: FileText, tone: TYPE_TONE.variable.file },
};

export const ADMIN_TYPES: Record<Key<"admin">, { icon: LucideIcon }> = {
  project: { icon: FolderOpen },
  member: { icon: UserPlus },
  cliToken: { icon: KeyRound },
};
