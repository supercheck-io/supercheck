import type { ColorName } from "@/lib/theme";

// No red: that is for time nobody covers.
const TONES = ["Cobalt", "Teal", "Orchid", "Olive", "Sky", "Slate"] as const;

const own = (id: string) => {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return hash % TONES.length;
};

/** The colour of each person on a schedule, always next to their name or initials. The same rules as on the web (app/src/components/on-call/person-tone.ts): keep them alike. */
export function personTones({ members, covers }: { members: { id: string }[]; covers: { person: { id: string } }[] }): (id: string) => ColorName {
  const picked = new Map<string, number>();
  for (const group of [members, covers.map((cover) => cover.person)]) {
    for (const id of group.map((person) => person.id).sort()) {
      if (picked.has(id)) continue;
      const taken = new Set(picked.values());
      const free = TONES.map((_, step) => (own(id) + step) % TONES.length).find((tone) => !taken.has(tone));
      picked.set(id, free ?? own(id));
    }
  }
  return (id) => `type${TONES[picked.get(id) ?? own(id)]!}`;
}
