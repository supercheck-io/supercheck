"use client";

import { useState, type ReactElement } from "react";
import { BOX, StepButtons, StoryButtons, stepRow } from "./step-controls";
import { StoryIcon } from "./story-icons";
import type { WalkthroughContent, WalkthroughStory } from "../../lib/walkthroughs";

type Actors = WalkthroughContent["actors"];

/** One step between the people and systems on top: an arrow from one to the other, or a dot for something one does alone. */
function Lane({ actors, from, to, number, state }: { actors: Actors; from: string; to?: string; number: number; state: "current" | "later" | "shown" }): ReactElement {
  const centre = (id: string) => ((actors.findIndex((actor) => actor.id === id) + 0.5) / actors.length) * 100;
  const start = centre(from);
  const end = to ? centre(to) : start;
  const forward = end > start;
  const line = { current: "bg-explainer-ringing-foreground", later: "bg-fd-border", shown: "bg-fd-muted-foreground" }[state];
  const head = `absolute top-1/2 size-2 -translate-y-1/2 border-t-2 ${{ current: "border-explainer-ringing-foreground", later: "border-fd-border", shown: "border-fd-muted-foreground" }[state]}`;
  return (
    <span aria-hidden="true" className="relative block h-7 sm:h-full sm:min-h-7">
      {actors.map((actor) => (
        <span key={actor.id} className="absolute -top-2 bottom-0 w-px bg-fd-border sm:-bottom-2" style={{ left: `${centre(actor.id)}%` }} />
      ))}
      {to && (
        <>
          {/* A highlighter behind the arrow: yellow alone is too faint on a white page. */}
          {state === "current" && <span className="absolute top-1/2 h-3 -translate-y-1/2 bg-explainer-ringing" style={{ left: `${Math.min(start, end)}%`, width: `${Math.abs(end - start)}%` }} />}
          <span className={`absolute top-1/2 h-0.5 -translate-y-1/2 ${line}`} style={{ left: `${Math.min(start, end)}%`, width: `${Math.abs(end - start)}%` }} />
          <span className={`${head} ${forward ? "-translate-x-full rotate-45 border-r-2" : "-rotate-45 border-l-2"}`} style={{ left: `${end}%` }} />
        </>
      )}
      <span
        className={`absolute top-1/2 flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border text-xs tabular-nums ${
          state === "later" ? "border-fd-border bg-fd-card" : "border-explainer-ringing bg-explainer-ringing font-semibold text-explainer-ringing-foreground"
        }`}
        style={{ left: `${start}%` }}
      >
        {number}
      </span>
    </span>
  );
}

const COLUMNS = "sm:grid sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] sm:gap-4";

function Story({ actors, story, cursor, onPick }: { actors: Actors; story: WalkthroughStory; cursor: number | null; onPick: (index: number) => void }): ReactElement {
  const name = (id: string) => actors.find((actor) => actor.id === id)!.label;
  return (
    <>
      <div aria-hidden="true" className={`border-l-4 border-transparent px-2 pb-2 ${COLUMNS}`}>
        <div className="grid text-center text-xs font-medium" style={{ gridTemplateColumns: `repeat(${actors.length}, minmax(0, 1fr))` }}>
          {actors.map((actor) => (
            <span key={actor.id} className="mx-0.5 flex flex-col items-center justify-center gap-1 rounded-md border border-fd-border bg-fd-muted px-0.5 py-1.5 leading-tight max-[359px]:text-[10px]">
              <StoryIcon name={actor.label} className="size-5" />
              {actor.label}
            </span>
          ))}
        </div>
      </div>
      <ol aria-label="Steps of the story" className="divide-y divide-fd-border border-t border-fd-border text-sm">
        {story.steps.map((step, index) => (
          <li key={step.text} aria-current={index === cursor ? "step" : undefined}>
            <button type="button" onClick={() => onPick(index)} className={`block ${COLUMNS} sm:items-stretch ${stepRow(index, cursor)}`}>
              <Lane actors={actors} from={step.from} to={step.to} number={index + 1} state={index === cursor ? "current" : cursor !== null && index > cursor ? "later" : "shown"} />
              <span className="block min-w-0 self-center pt-1 sm:pt-0">
                <span className="sr-only">{step.to ? `${name(step.from)} to ${name(step.to)}: ` : `${name(step.from)}: `}</span>
                {step.text}
              </span>
            </button>
          </li>
        ))}
      </ol>
    </>
  );
}

/** A clickable overview of who does what, in order. For behaviour that depends on time, use `<Explainer>`. */
export function Walkthrough({ actors, stories }: WalkthroughContent): ReactElement {
  const [storyId, setStoryId] = useState(stories[0]!.id);
  const [cursor, setCursor] = useState<number | null>(null);
  const active = stories.find((story) => story.id === storyId) ?? stories[0]!;

  return (
    <div className={BOX}>
      <p className="sr-only" role="status" aria-live="polite">
        {cursor === null ? `${active.label}. Showing all ${active.steps.length} steps.` : `Step ${cursor + 1} of ${active.steps.length}: ${active.steps[cursor]!.text}`}
      </p>
      <StoryButtons
        stories={stories}
        active={storyId}
        onPick={(id) => {
          setStoryId(id);
          setCursor(null);
        }}
      />
      <StepButtons count={active.steps.length} cursor={cursor} onStep={setCursor} spaced={stories.length > 1} />
      {/* Every story takes the same space, so nothing jumps when another one is picked. */}
      <div className="mt-5 grid">
        {stories.map((story) => (
          <div key={story.id} className={`col-start-1 row-start-1 min-w-0 ${story.id === storyId ? "visible" : "invisible"}`} aria-hidden={story.id === storyId ? undefined : true}>
            <Story actors={actors} story={story} cursor={story.id === storyId ? cursor : null} onPick={setCursor} />
          </div>
        ))}
      </div>
    </div>
  );
}
