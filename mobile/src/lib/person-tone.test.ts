import { personTones } from "@/lib/person-tone";

const people = (...ids: string[]) => ids.map((id) => ({ id }));
const covers = (...ids: string[]) => ids.map((id) => ({ person: { id } }));

// app/src/components/on-call/person-tone.spec.ts has the same table: both apps must give a person the same colour.
it("gives the colours the web gives", () => {
  const tone = personTones({ members: people("ana", "ben", "cleo", "kim"), covers: covers("dana", "lee") });
  expect(["ana", "ben", "cleo", "kim", "dana", "lee", "someone-else"].map(tone)).toEqual(["typeSky", "typeOlive", "typeSlate", "typeCobalt", "typeOrchid", "typeTeal", "typeCobalt"]);
});

it("keeps a member's colour when the order changes or cover is added", () => {
  const before = personTones({ members: people("ana", "ben", "cleo"), covers: [] });
  const after = personTones({ members: people("cleo", "ana", "ben"), covers: covers("a", "b", "ben") });
  for (const id of ["ana", "ben", "cleo"]) expect(after(id)).toBe(before(id));
});
