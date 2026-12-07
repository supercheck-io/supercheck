import Image from "next/image";
import Link from "next/link";
import * as lucide from "lucide-react";
import { ArrowRight, BellRing, ChevronDown, Code, Globe, ListFilter, Siren, Sparkles, type LucideIcon } from "lucide-react";
import { K6Mark, PlaywrightMark } from "./landing/tool-logos";
import type { Area } from "./landing/ui";
import { comparisons } from "../lib/compare";
import { alternatives } from "../lib/alternatives";
import { formatDate } from "../lib/format";

// Literal class maps so Tailwind sees every class. Area colours carry meaning (DESIGN.md), never decoration.
export const AREA_TEXT: Record<Area, string> = {
  automate: "text-automate",
  monitor: "text-monitor",
  respond: "text-respond",
  communicate: "text-communicate",
  ai: "text-ai",
};
export const AREA_SOFT: Record<Area, string> = {
  automate: "bg-automate/10 text-automate",
  monitor: "bg-monitor/10 text-monitor",
  respond: "bg-respond/10 text-respond",
  communicate: "bg-communicate/10 text-communicate",
  ai: "bg-ai/10 text-ai",
};
const AREA_BAND: Record<Area, string> = {
  automate: "bg-automate/10 border-automate/20",
  monitor: "bg-monitor/10 border-monitor/20",
  respond: "bg-respond/10 border-respond/20",
  communicate: "bg-communicate/10 border-communicate/20",
  ai: "bg-ai/10 border-ai/20",
};
// The app has no per-area icon, so each area uses its main destination's icon from app/src/lib/nav-areas.ts:
// Tests, Monitors, Incidents, Notifications and Copilot.
export const AREA_ICON: Record<Area, LucideIcon> = {
  automate: Code,
  monitor: Globe,
  respond: Siren,
  communicate: BellRing,
  ai: Sparkles,
};

export const cardClass =
  "group flex h-full flex-col overflow-hidden rounded-xl border border-fd-border bg-fd-background transition-colors hover:border-fd-foreground/30 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fd-primary";

const cta = (label: string) => (
  <span className="mt-5 inline-flex items-center gap-1 text-sm font-medium text-fd-primary">
    {label}
    <ArrowRight className="size-3.5 transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none" aria-hidden="true" />
  </span>
);

/** The Supercheck logo in a tile, sized to sit beside a VendorTile. */
export function SupercheckTile({ className = "size-10" }: { className?: string }) {
  return (
    <span className={`inline-flex shrink-0 items-center justify-center rounded-lg border border-fd-border bg-fd-background ${className}`}>
      <Image src="/supercheck-logo.png" alt="" width={24} height={24} className="size-[55%] rounded-[4px]" />
    </span>
  );
}

/** A competitor shown by its initial, never its logo: we name other products, we do not use their marks. */
export function VendorTile({ name, className = "size-10 text-base" }: { name: string; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center rounded-lg border border-fd-border bg-fd-muted font-semibold text-fd-muted-foreground ${className}`}
    >
      {name.charAt(0)}
    </span>
  );
}

/** Tag pill in a post's area colour. */
export function TagChip({ area, children }: { area: Area; children: React.ReactNode }) {
  return <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${AREA_SOFT[area]}`}>{children}</span>;
}

/** Cards for every comparison and alternatives page; `exclude` drops the page being viewed. */
export function ComparisonCards({ exclude, className = "" }: { exclude?: string; className?: string }) {
  const items = [
    ...comparisons.map((c) => ({
      href: `/compare/${c.slug}`,
      title: `Supercheck vs ${c.name}`,
      body: c.tagline,
      vendor: c.name,
      label: "Compare",
    })),
    ...alternatives.map((a) => ({
      href: `/alternatives/${a.slug}`,
      title: `${a.name} alternatives`,
      body: `${a.options.length} options, with licenses, hosting and trade-offs`,
      vendor: undefined,
      label: "See the options",
    })),
  ].filter((item) => item.href !== exclude);

  return (
    <ul className={`grid gap-4 sm:grid-cols-2 lg:grid-cols-4 ${className}`}>
      {items.map((item) => (
        <li key={item.href}>
          <Link href={item.href} className={`${cardClass} p-6`}>
            <span className="flex items-center gap-2">
              {item.vendor ? (
                <>
                  <SupercheckTile className="size-9" />
                  <span className="text-xs font-medium text-fd-muted-foreground">vs</span>
                  <VendorTile name={item.vendor} className="size-9 text-sm" />
                </>
              ) : (
                <span aria-hidden="true" className={`inline-flex size-9 items-center justify-center rounded-lg ${AREA_SOFT.monitor}`}>
                  <ListFilter className="size-[18px]" />
                </span>
              )}
            </span>
            <span className="mt-4 font-semibold">{item.title}</span>
            <span className="mt-1.5 flex-1 text-sm leading-relaxed text-fd-muted-foreground">{item.body}</span>
            {cta(item.label)}
          </Link>
        </li>
      ))}
    </ul>
  );
}

export interface PostSummary {
  url: string;
  title: string;
  description?: string;
  date: Date;
  tags: string[];
  area: Area;
  icon?: string;
  minutes: number;
}

/** A post's icon: the Playwright or k6 mark, a named lucide icon, or its area icon. */
export function PostIcon({ name, area, className }: { name?: string; area: Area; className: string }) {
  if (name === "playwright") return <PlaywrightMark className={className} />;
  if (name === "k6") return <K6Mark className={className} />;
  const named = name ? (lucide as unknown as Record<string, LucideIcon | undefined>)[name] : undefined;
  // Front matter is not type-checked against lucide, so fail the build on a typo.
  if (name && !named) throw new Error(`Unknown blog icon "${name}"`);
  const Icon = named ?? AREA_ICON[area];
  return <Icon className={className} />;
}

const AREA_LABEL: Record<Area, string> = {
  automate: "Automate",
  monitor: "Monitor",
  respond: "Respond",
  communicate: "Communicate",
  ai: "AI SRE",
};

/** Blog post card: an area band (icon and area name), tags, title, description, date and reading time.
 *  `featured` lays the band beside the text from `md`. */
export function PostCard({ post, featured = false, headingLevel = 2 }: { post: PostSummary; featured?: boolean; headingLevel?: 2 | 3 }) {
  const Heading = headingLevel === 2 ? "h2" : "h3";
  return (
    <article className="h-full">
      <Link href={post.url} className={`${cardClass} ${featured ? "md:flex-row" : ""}`}>
        <span
          aria-hidden="true"
          className={`flex shrink-0 items-center gap-3 border-b px-6 py-5 ${AREA_BAND[post.area]} ${
            featured ? "md:w-2/5 md:flex-col md:justify-center md:border-r md:border-b-0 md:py-10" : ""
          }`}
        >
          <span
            className={`inline-flex items-center justify-center rounded-xl border border-fd-border/60 bg-fd-background shadow-sm ${AREA_TEXT[post.area]} ${
              featured ? "size-12 md:size-20" : "size-12"
            }`}
          >
            <PostIcon name={post.icon} area={post.area} className={featured ? "size-6 md:size-10" : "size-6"} />
          </span>
          <span className={`text-sm font-semibold ${AREA_TEXT[post.area]}`}>{AREA_LABEL[post.area]}</span>
        </span>
        <span className={`flex flex-1 flex-col p-6 ${featured ? "md:p-8" : ""}`}>
          <span className="flex flex-wrap gap-1.5">
            {post.tags.map((tag) => (
              <TagChip key={tag} area={post.area}>
                {tag}
              </TagChip>
            ))}
          </span>
          <Heading className={`mt-4 text-balance font-semibold tracking-tight ${featured ? "text-2xl md:text-3xl" : "text-lg"}`}>{post.title}</Heading>
          <span className="mt-2 flex-1 text-pretty text-sm leading-relaxed text-fd-muted-foreground">{post.description}</span>
          <span className="mt-5 text-xs text-fd-muted-foreground">
            <time dateTime={post.date.toISOString()}>{formatDate(post.date)}</time>
            {", "}
            {post.minutes} min read
          </span>
        </span>
      </Link>
    </article>
  );
}

/** FAQ as an accordion; the first answer starts open. Pair with faqJsonLd for the same items. */
export function FaqAccordion({ items, className = "" }: { items: { question: string; answer: string }[]; className?: string }) {
  return (
    <div className={`max-w-3xl divide-y divide-fd-border rounded-xl border border-fd-border bg-fd-background ${className}`}>
      {items.map((item, i) => (
        <details key={item.question} className="group" open={i === 0}>
          <summary className="flex cursor-pointer list-none items-center justify-between gap-4 rounded-xl px-5 py-4 font-semibold focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-fd-primary [&::-webkit-details-marker]:hidden">
            {item.question}
            <ChevronDown
              className="size-4 shrink-0 text-fd-muted-foreground transition-transform group-open:rotate-180 motion-reduce:transition-none"
              aria-hidden="true"
            />
          </summary>
          <p className="px-5 pb-5 text-sm leading-relaxed text-fd-muted-foreground">{item.answer}</p>
        </details>
      ))}
    </div>
  );
}
