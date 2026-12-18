"use client";

import { Button } from "@/components/ui/button";
import {
  Code,
  Database,
  Gauge,
  GraduationCap,
  Handshake,
  Layers,
  LifeBuoy,
  Loader2,
  MapPin,
  ScanSearch,
  SlidersHorizontal,
  Sparkles,
  Tally4,
  Users,
  Wallet,
  Globe,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { PLAN_FEATURE_TONE, featureLead, type PlanFeature, type PlanFeatureKind } from "@/lib/billing/pricing-copy";

/** Same icons and area colours as the marketing pricing page (docs/src/app/pricing/page.tsx). */
const FEATURE_ICON: Record<PlanFeatureKind, LucideIcon> = {
  monitors: Globe,
  browser: Code,
  load: Gauge,
  aiCredits: Sparkles,
  investigations: ScanSearch,
  overageCap: Wallet,
  concurrency: Layers,
  team: Users,
  statusPages: Tally4,
  support: LifeBuoy,
  allowances: SlidersHorizontal,
  locations: MapPin,
  aiProvider: Sparkles,
  retention: Database,
  sla: Handshake,
  onboarding: GraduationCap,
};

const TONE_TEXT = {
  monitor: "text-monitor",
  automate: "text-automate",
  ai: "text-ai",
  organization: "text-organization",
  statuspage: "text-statuspage",
  communicate: "text-communicate",
} as const;

interface PricingTierCardProps {
  name: string;
  price?: number;
  priceInterval?: string;
  tagline: string;
  features: PlanFeature[];
  ctaText: string;
  ctaHref?: string;
  onCtaClick?: () => void;
  loading?: boolean;
  disabled?: boolean;
  highlighted?: boolean;
}

/** One column of the joined plan grid; matches the plan columns on the marketing pricing page. */
export function PricingTierCard({
  name,
  price,
  priceInterval,
  tagline,
  features,
  ctaText,
  ctaHref,
  onCtaClick,
  loading = false,
  disabled = false,
  highlighted = false,
}: PricingTierCardProps) {
  // Same 40px height and padding as the marketing pricing page buttons.
  const ctaClass = "mt-8 w-full px-4 sm:w-auto sm:self-start";
  const variant = highlighted ? "default" : "outline";
  return (
    <div
      className={cn(
        "flex flex-col p-6 sm:p-8 [&:not(:first-child)]:border-t lg:[&:not(:first-child)]:border-t-0 lg:[&:not(:first-child)]:border-l",
        highlighted ? "bg-background" : "bg-card",
      )}
    >
      <h2 className="flex h-6 items-center gap-2 text-sm font-medium">
        {name}
        {highlighted && (
          <span className="rounded-full border px-2 py-0.5 text-xs font-medium text-muted-foreground">Recommended</span>
        )}
      </h2>
      {/* Fixed height so the smaller "Custom" keeps the taglines in line with the priced plans. */}
      <div className="mt-4 flex h-12 items-baseline gap-1.5">
        <span className={cn("font-semibold tracking-tight", price === undefined ? "text-3xl" : "text-5xl")}>
          {price === undefined ? "Custom" : `$${price}`}
        </span>
        {price !== undefined && priceInterval && (
          <span className="text-sm text-muted-foreground">/{priceInterval}</span>
        )}
      </div>
      <p className="mt-4 min-h-10 max-w-xs text-pretty text-sm text-muted-foreground">{tagline}</p>
      <ul className="mt-6 flex-1 space-y-3 border-t pt-6">
        {features.map(({ kind, text, hint }) => {
          const Icon = FEATURE_ICON[kind];
          const [lead, rest] = featureLead(text);
          return (
            <li key={text} className="flex items-start gap-3 text-sm leading-6">
              <Icon aria-hidden="true" className={cn("mt-1 size-4 shrink-0", TONE_TEXT[PLAN_FEATURE_TONE[kind]])} />
              <span className="min-w-0">
                <span>
                  {lead && <span className="font-semibold">{lead}</span>}
                  {rest}
                </span>
                {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
              </span>
            </li>
          );
        })}
      </ul>
      {ctaHref ? (
        <Button className={ctaClass} variant={variant} size="lg" asChild>
          <a href={ctaHref}>{ctaText}</a>
        </Button>
      ) : (
        <Button className={ctaClass} variant={variant} size="lg" onClick={onCtaClick} disabled={loading || disabled}>
          {loading ? (
            <>
              <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
              Opening checkout...
            </>
          ) : (
            ctaText
          )}
        </Button>
      )}
    </div>
  );
}
