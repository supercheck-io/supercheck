"use client";

import { useId, useState, type ReactElement } from "react";
import { ArrowLeft, ArrowRight, RotateCcw, type LucideIcon } from "lucide-react";
import {
  buildScenarioView,
  formatClock,
  keyItems,
  percentAt,
  type ExplainerContent,
  type ResolvedMoment,
  type ScenarioView,
  type Tone,
} from "../../lib/explainer";

const TONE_CLASS: Record<Tone, string> = {
  alert: "z-10 border-explainer-ringing bg-explainer-ringing text-explainer-ringing-foreground",
  quiet: "z-[1] border-transparent text-fd-muted-foreground",
};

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

function Timeline({ view, activeMinute }: { view: ScenarioView; activeMinute: number | null }): ReactElement {
  const marker = activeMinute === null ? null : percentAt(view, activeMinute);
  return (
    <div aria-hidden="true" className="select-none">
      <div className="mb-1.5 flex items-center gap-2 text-[11px] tabular-nums text-fd-muted-foreground">
        <span aria-hidden="true" className="w-22 shrink-0 sm:w-30" />
        <span className="flex flex-1 justify-between">
          <span>{formatClock(view.axisStart)}</span>
          <span>{formatClock(view.axisEnd)}</span>
        </span>
      </div>
      <div className="space-y-1.5">
        {view.rows.map((row) => (
          <div key={row.id} className="flex items-center gap-2">
            <div className="w-22 shrink-0 truncate text-xs font-medium sm:w-30">{row.label}</div>
            <div className="relative h-7 min-w-0 flex-1 overflow-hidden rounded-md border border-fd-border bg-fd-muted">
              {row.bars.map((bar) => {
                const lit = bar.tone === "alert" && activeMinute !== null && activeMinute >= bar.from && activeMinute < bar.to;
                return (
                  <div
                    key={`${bar.row}-${bar.from}-${bar.to}-${bar.label}`}
                    className={`absolute top-0.5 bottom-0.5 flex items-center justify-start overflow-hidden rounded border px-1 text-[11px] leading-none font-medium ${TONE_CLASS[bar.tone]} ${lit ? "outline outline-2 outline-offset-[-2px] outline-fd-foreground" : ""}`}
                    style={{ left: `${bar.left}%`, width: `${bar.width}%`, minWidth: bar.label ? "2.5rem" : undefined }}
                  >
                    <span className="truncate">{bar.label}</span>
                  </div>
                );
              })}
              {marker !== null && (
                <span
                  className="pointer-events-none absolute top-0 bottom-0 z-0 w-0.5 bg-fd-foreground/35"
                  style={{ left: `${marker}%` }}
                />
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function MomentList({ view, activeIndex, onPick }: { view: ScenarioView; activeIndex: number | null; onPick: (index: number) => void }): ReactElement {
  return (
    <ol aria-label="Story times" className="divide-y divide-fd-border border-t border-fd-border text-sm">
      {view.moments.map((moment, index) => (
        <li key={moment.id} aria-current={index === activeIndex ? "step" : undefined}>
          <button
            type="button"
            onClick={() => onPick(index)}
            className={`flex min-h-10 w-full cursor-pointer gap-3 border-l-2 px-2 py-2 text-left transition-colors motion-reduce:transition-none hover:bg-fd-muted/50 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-fd-primary ${
              index === activeIndex ? "border-fd-foreground bg-fd-accent" : "border-transparent"
            } ${activeIndex !== null && index > activeIndex ? "text-fd-muted-foreground" : "text-fd-foreground"}`}
          >
            <span className="w-12 shrink-0 tabular-nums text-fd-muted-foreground">{moment.time}</span>
            <span className="min-w-0">{moment.text}</span>
          </button>
        </li>
      ))}
    </ol>
  );
}

function activeMomentOf(view: ScenarioView, index: number | null): ResolvedMoment | null {
  if (index === null) return null;
  return view.moments[index] ?? null;
}

/** A clickable explainer: scenario buttons, a wait control, step buttons, a timeline, a key, a list of steps and a glossary. */
export function Explainer(content: ExplainerContent): ReactElement {
  const waitId = useId();
  const waits = content.waits?.length ? content.waits : undefined;
  const [scenarioId, setScenarioId] = useState(content.defaultScenarioId ?? content.scenarios[0]!.id);
  const [wait, setWait] = useState(content.defaultWait ?? waits?.[1] ?? 1);
  const [cursor, setCursor] = useState<number | null>(null);

  const views = content.scenarios.map((scenario) => buildScenarioView(scenario, wait, content.startMinute, content.keyLabels));
  const active = views.find((view) => view.id === scenarioId) ?? views[0]!;
  const activeMoment = activeMomentOf(active, cursor);
  const key = keyItems([...new Set(views.flatMap((view) => view.tones))], content.keyLabels);
  const status = [
    activeMoment
      ? `Step ${cursor! + 1} of ${active.moments.length}: ${activeMoment.time} ${activeMoment.text}`
      : active.label,
    activeMoment ? null : waits ? `${content.waitLabel ?? "Wait"} ${wait} ${wait === 1 ? "minute" : "minutes"}.` : null,
    activeMoment ? null : `Showing all ${active.moments.length} steps.`,
  ]
    .filter(Boolean)
    .join(" ");

  const pickScenario = (id: string) => {
    setScenarioId(id);
    setCursor(null);
  };
  const pickWait = (minutes: number) => {
    setWait(minutes);
    setCursor(null);
  };

  return (
    <div className="not-prose my-6 rounded-xl border border-fd-border bg-fd-card p-4 text-fd-card-foreground sm:p-6">
      <p className="sr-only" role="status" aria-live="polite">
        {status}
      </p>

      {views.length > 1 && (
        <div role="group" aria-label="Story" className="flex flex-wrap justify-center gap-2">
          {views.map((view) => (
            <button
              key={view.id}
              type="button"
              aria-pressed={view.id === scenarioId}
              onClick={() => pickScenario(view.id)}
              className={CHOICE(view.id === scenarioId)}
            >
              {view.label}
            </button>
          ))}
        </div>
      )}

      {waits && (
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          <label htmlFor={waitId} className="text-sm text-fd-muted-foreground">
            {content.waitLabel ?? "Wait"}
          </label>
          <select
            id={waitId}
            value={wait}
            onChange={(event) => pickWait(Number(event.target.value))}
            className="h-10 rounded-md border border-fd-border bg-fd-background px-3 text-sm text-fd-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fd-primary"
          >
            {waits.map((minutes) => (
              <option key={minutes} value={minutes}>
                {minutes} {minutes === 1 ? "minute" : "minutes"}
              </option>
            ))}
          </select>
        </div>
      )}

      <div role="group" aria-label="Steps" className={`${views.length > 1 || waits ? "mt-4" : ""} flex items-center justify-center gap-1 sm:gap-2`}>
        <StepButton icon={ArrowLeft} label="Back" off={cursor === null} onStep={() => setCursor(cursor ? cursor - 1 : null)} />
        <span aria-hidden="true" className="w-14 whitespace-nowrap text-center text-sm tabular-nums text-fd-muted-foreground sm:w-16">
          {cursor === null ? `${active.moments.length} steps` : `${cursor + 1} of ${active.moments.length}`}
        </span>
        <StepButton icon={ArrowRight} label="Next" iconAfter main off={cursor === active.moments.length - 1} onStep={() => setCursor(cursor === null ? 0 : cursor + 1)} />
        <StepButton icon={RotateCcw} label="Reset" compact off={cursor === null} onStep={() => setCursor(null)} />
      </div>

      <div className="mt-5 grid">
        {views.map((view) => {
          const isActive = view.id === scenarioId;
          return (
            <div
              key={view.id}
              className={`col-start-1 row-start-1 min-w-0 ${isActive ? "visible" : "invisible"}`}
              aria-hidden={isActive ? undefined : true}
            >
              <Timeline view={view} activeMinute={isActive ? (activeMoment?.minute ?? null) : null} />
            </div>
          );
        })}
      </div>

      <ul aria-label="Colour key" className="mt-3 flex flex-wrap gap-x-4 gap-y-2 text-xs text-fd-muted-foreground">
        {key.map((item) => (
          <li key={item.tone} className="flex items-center gap-2">
            <span
              aria-hidden="true"
              className={`inline-block h-3 w-6 rounded border ${item.tone === "alert" ? "border-explainer-ringing bg-explainer-ringing" : "border-fd-border bg-fd-muted"}`}
            />
            {item.label}
          </li>
        ))}
      </ul>

      <div className="mt-4 grid">
        {views.map((view) => {
          const isActive = view.id === scenarioId;
          return (
            <div
              key={view.id}
              className={`col-start-1 row-start-1 min-w-0 ${isActive ? "visible" : "invisible"}`}
              aria-hidden={isActive ? undefined : true}
            >
              <MomentList view={view} activeIndex={isActive ? cursor : null} onPick={setCursor} />
            </div>
          );
        })}
      </div>

      {content.link && (
        <div className="mt-4">
          <a
            href={content.link.href}
            className="inline-flex min-h-10 items-center text-sm font-medium text-fd-primary underline underline-offset-4 hover:no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fd-primary"
          >
            {content.link.label}
          </a>
        </div>
      )}

      {content.glossary?.length ? (
        <dl className="mt-5 grid gap-x-6 gap-y-2 border-t border-fd-border pt-4 text-sm sm:grid-cols-2">
          {content.glossary.map((entry) => (
            <div key={entry.term} className="min-w-0">
              <dt className="inline font-medium">{entry.term} </dt>
              <dd className="inline text-fd-muted-foreground">{entry.definition}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </div>
  );
}
