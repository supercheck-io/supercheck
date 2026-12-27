/** Colour roles a docs explainer may use. Yellow is only "ringing, or needs someone now". */
export type Tone = "alert" | "quiet";

export const TONES: Record<Tone, { label: string }> = {
  alert: { label: "Ringing, or needs someone now" },
  quiet: { label: "No page going out" },
};

export const TONE_IDS = Object.keys(TONES) as Tone[];

/** When a moment or bar end happens. `step` is one wait; `after` names an earlier moment. */
export type TimeSpec =
  | { at: number }
  | { step: number }
  | { step: number; fraction: number }
  | { after: string; plus: number };

export type ExplainerRow = { id: string; label: string };

export type ExplainerBar = {
  row: string;
  from: TimeSpec;
  to: TimeSpec;
  tone: Tone;
  label: string;
};

export type ExplainerMoment = { id: string; time: TimeSpec; text: string };

export type ExplainerScenario = {
  id: string;
  label: string;
  rows: ExplainerRow[];
  bars: ExplainerBar[];
  moments: ExplainerMoment[];
};

export type GlossaryEntry = { term: string; definition: string };

export type ExplainerContent = {
  startMinute: number;
  waitLabel?: string;
  waits?: number[];
  defaultWait?: number;
  defaultScenarioId?: string;
  scenarios: ExplainerScenario[];
  glossary?: GlossaryEntry[];
  link?: { label: string; href: string };
  /** Page words for the colour key; defaults to the shared tone labels. */
  keyLabels?: Partial<Record<Tone, string>>;
};

export type ResolvedMoment = { id: string; minute: number; time: string; text: string };

export type ResolvedBar = {
  row: string;
  from: number;
  to: number;
  left: number;
  width: number;
  tone: Tone;
  label: string;
};

export type ScenarioView = {
  id: string;
  label: string;
  rows: { id: string; label: string; bars: ResolvedBar[] }[];
  moments: ResolvedMoment[];
  axisStart: number;
  axisEnd: number;
  tones: Tone[];
  key: { tone: Tone; label: string }[];
};

/** Minutes past midnight as HH:MM, rounding down to the minute shown. */
export function formatClock(minute: number): string {
  const total = ((Math.floor(minute) % 1440) + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

export function percentAt(view: Pick<ScenarioView, "axisStart" | "axisEnd">, minute: number): number {
  const span = view.axisEnd - view.axisStart;
  if (span <= 0) return 0;
  return Math.min(100, Math.max(0, ((minute - view.axisStart) / span) * 100));
}

export function keyItems(tones: Tone[], keyLabels: Partial<Record<Tone, string>> = {}): { tone: Tone; label: string }[] {
  const used = new Set(tones);
  return TONE_IDS.filter((tone) => used.has(tone)).map((tone) => ({ tone, label: keyLabels[tone] ?? TONES[tone].label }));
}

/** Resolves a scenario's times for one wait and lays its bars on a shared time axis. */
export function buildScenarioView(
  scenario: ExplainerScenario,
  waitMinutes: number,
  startMinute: number,
  keyLabels: Partial<Record<Tone, string>> = {},
): ScenarioView {
  const anchors = new Map<string, number>();

  const resolve = (time: TimeSpec): number => {
    if ("at" in time) return startMinute + time.at;
    if ("step" in time) {
      const base = startMinute + time.step * waitMinutes;
      return "fraction" in time ? base + waitMinutes * time.fraction : base;
    }
    const anchor = anchors.get(time.after);
    if (anchor === undefined) throw new Error(`Unknown moment "${time.after}" in scenario "${scenario.id}"`);
    return anchor + time.plus;
  };

  const moments: ResolvedMoment[] = scenario.moments.map((moment) => {
    const minute = resolve(moment.time);
    anchors.set(moment.id, minute);
    return { id: moment.id, minute, time: formatClock(minute), text: moment.text };
  });

  const rawBars = scenario.bars.map((bar) => {
    const from = resolve(bar.from);
    const to = resolve(bar.to);
    if (to < from) throw new Error(`Bar "${bar.label}" ends before it starts in scenario "${scenario.id}"`);
    return { ...bar, from, to };
  });

  const times = [...moments.map((moment) => moment.minute), ...rawBars.flatMap((bar) => [bar.from, bar.to])];
  const axisStart = Math.min(...times);
  const axisEnd = Math.max(...times);
  const axis = { axisStart, axisEnd };

  const rows = scenario.rows.map((row) => ({
    id: row.id,
    label: row.label,
    bars: rawBars
      .filter((bar) => bar.row === row.id)
      .sort((a, b) => a.from - b.from || a.to - b.to)
      .map(({ row: barRow, from, to, tone, label }) => ({
        row: barRow,
        from,
        to,
        left: percentAt(axis, from),
        width: Math.max(0, percentAt(axis, to) - percentAt(axis, from)),
        tone,
        label,
      })),
  }));

  const used = new Set<Tone>();
  for (const bar of rawBars) used.add(bar.tone);
  const tones = TONE_IDS.filter((tone) => used.has(tone));

  return {
    id: scenario.id,
    label: scenario.label,
    rows,
    moments,
    axisStart,
    axisEnd,
    tones,
    key: keyItems(tones, keyLabels),
  };
}
