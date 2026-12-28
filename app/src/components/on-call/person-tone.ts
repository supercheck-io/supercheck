type Tone = "cobalt" | "teal" | "orchid" | "olive" | "sky" | "slate";
type Look = { /** A shift: tint with a solid left edge. */ bar: string; /** The same shift once it is over. */ past: string; /** A dot or a filled line. */ fill: string };

// No red: that is for time nobody covers.
const TONES: Tone[] = ["cobalt", "teal", "orchid", "olive", "sky", "slate"];
// Literal class names so Tailwind keeps them.
const LOOK: Record<Tone, Look> = {
  cobalt: { bar: "border-l-type-cobalt bg-type-cobalt/25", past: "border-l-type-cobalt/50 bg-type-cobalt/10", fill: "bg-type-cobalt" },
  teal: { bar: "border-l-type-teal bg-type-teal/30", past: "border-l-type-teal/50 bg-type-teal/10", fill: "bg-type-teal" },
  orchid: { bar: "border-l-type-orchid bg-type-orchid/25", past: "border-l-type-orchid/50 bg-type-orchid/10", fill: "bg-type-orchid" },
  olive: { bar: "border-l-type-olive bg-type-olive/30", past: "border-l-type-olive/50 bg-type-olive/15", fill: "bg-type-olive" },
  sky: { bar: "border-l-type-sky bg-type-sky/25", past: "border-l-type-sky/50 bg-type-sky/10", fill: "bg-type-sky" },
  slate: { bar: "border-l-type-slate bg-type-slate/25", past: "border-l-type-slate/50 bg-type-slate/10", fill: "bg-type-slate" },
};
export const NOBODY_BAR = "border border-dashed border-destructive text-destructive";

const own = (id: string) => {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return hash % TONES.length;
};

/**
 * The colour of each person on a schedule, the same in the calendar, the lists and the phone app (mobile/src/lib/person-tone.ts, keep them alike).
 * It comes from the person's id; where two on one schedule would share it, the later one takes the next free colour. Members go first, so cover never changes theirs.
 */
export function personTones(schedule: { members: { id: string }[]; covers: { person: { id: string } }[] }): (id: string) => Tone {
  const picked = new Map<string, number>();
  for (const group of [schedule.members, schedule.covers.map((cover) => cover.person)]) {
    for (const id of group.map((person) => person.id).sort()) {
      if (picked.has(id)) continue;
      const taken = new Set(picked.values());
      const free = TONES.map((_, step) => (own(id) + step) % TONES.length).find((tone) => !taken.has(tone));
      picked.set(id, free ?? own(id));
    }
  }
  return (id) => TONES[picked.get(id) ?? own(id)]!;
}

export const personLook = (schedule: Parameters<typeof personTones>[0]) => {
  const toneOf = personTones(schedule);
  return (id: string) => LOOK[toneOf(id)];
};
