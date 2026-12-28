"use client";

import type { ReactElement } from "react";
import { ArrowLeft, ArrowRight, RotateCcw, type LucideIcon } from "lucide-react";

/** What every interactive story shares, so `<Explainer>` and `<Walkthrough>` look and work the same. */
export const BOX = "not-prose my-6 rounded-xl border border-fd-border bg-fd-card p-4 text-fd-card-foreground sm:p-6";

/** The row of one step: the current one is marked, the later ones are dimmed. */
export const stepRow = (index: number, cursor: number | null) =>
  `min-h-10 w-full cursor-pointer border-l-4 px-2 py-2 text-left transition-colors motion-reduce:transition-none hover:bg-fd-muted/50 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-fd-primary ${
    index === cursor ? "border-explainer-ringing bg-fd-accent" : "border-transparent"
  } ${cursor !== null && index > cursor ? "text-fd-muted-foreground" : "text-fd-foreground"}`;

const BUTTON =
  "inline-flex min-h-10 items-center justify-center rounded-md border px-3 text-sm transition-colors motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fd-primary aria-disabled:cursor-not-allowed aria-disabled:opacity-50";
const CHOICE = (pressed: boolean) =>
  `${BUTTON} ${pressed ? "border-fd-foreground bg-fd-muted font-semibold text-fd-foreground" : "border-fd-border bg-fd-background text-fd-foreground hover:bg-fd-muted/50"}`;

/** `aria-disabled`, not `disabled`: at the first and last step the button keeps the keyboard focus. */
function StepButton({ icon: Icon, label, iconAfter, main, compact, off, onStep }: { icon: LucideIcon; label: string; iconAfter?: boolean; main?: boolean; compact?: boolean; off: boolean; onStep: () => void }): ReactElement {
  const tone = main
    ? "border-fd-foreground bg-fd-foreground text-fd-background hover:bg-fd-foreground/90"
    : "border-fd-border bg-fd-background text-fd-foreground hover:bg-fd-muted/50";
  return (
    <button type="button" aria-disabled={off} onClick={off ? undefined : onStep} className={`${BUTTON} gap-1.5 px-2.5 sm:px-3 ${tone} ${iconAfter ? "flex-row-reverse" : ""}`}>
      <Icon aria-hidden="true" className="size-4 shrink-0" />
      <span className={compact ? "max-[359px]:sr-only" : undefined}>{label}</span>
    </button>
  );
}

export function StoryButtons({ stories, active, onPick }: { stories: { id: string; label: string }[]; active: string; onPick: (id: string) => void }): ReactElement | null {
  if (stories.length < 2) return null;
  return (
    <div role="group" aria-label="Story" className="flex flex-wrap justify-center gap-2">
      {stories.map((story) => (
        <button key={story.id} type="button" aria-pressed={story.id === active} onClick={() => onPick(story.id)} className={CHOICE(story.id === active)}>
          {story.label}
        </button>
      ))}
    </div>
  );
}

/** `cursor` is null while the whole story shows. */
export function StepButtons({ count, cursor, spaced, onStep }: { count: number; cursor: number | null; spaced: boolean; onStep: (cursor: number | null) => void }): ReactElement {
  return (
    <div role="group" aria-label="Steps" className={`${spaced ? "mt-4" : ""} flex items-center justify-center gap-1 sm:gap-2`}>
      <StepButton icon={ArrowLeft} label="Back" off={cursor === null} onStep={() => onStep(cursor ? cursor - 1 : null)} />
      <span aria-hidden="true" className="w-14 whitespace-nowrap text-center text-sm tabular-nums text-fd-muted-foreground sm:w-16">
        {cursor === null ? `${count} steps` : `${cursor + 1} of ${count}`}
      </span>
      <StepButton icon={ArrowRight} label="Next" iconAfter main off={cursor === count - 1} onStep={() => onStep(cursor === null ? 0 : cursor + 1)} />
      <StepButton icon={RotateCcw} label="Reset" compact off={cursor === null} onStep={() => onStep(null)} />
    </div>
  );
}
