import { personLook, personTones } from "./person-tone";

const people = (...ids: string[]) => ids.map((id) => ({ id }));
const covers = (...ids: string[]) => ids.map((id) => ({ person: { id } }));

describe("personTones", () => {
  // mobile/src/lib/person-tone.test.ts has the same table: both apps must give a person the same colour.
  it("gives the colours the phone app gives", () => {
    const tone = personTones({ members: people("ana", "ben", "cleo", "kim"), covers: covers("dana", "lee") });
    expect(["ana", "ben", "cleo", "kim", "dana", "lee", "someone-else"].map(tone)).toEqual(["sky", "olive", "slate", "cobalt", "orchid", "teal", "cobalt"]);
  });

  it("does not depend on the order, and cover does not change a member's colour", () => {
    const before = personTones({ members: people("ana", "ben", "cleo"), covers: [] });
    const after = personTones({ members: people("cleo", "ana", "ben"), covers: covers("a", "b", "ben") });
    for (const id of ["ana", "ben", "cleo"]) expect(after(id)).toBe(before(id));
  });

  it("never repeats a colour for up to six people, and still answers for more", () => {
    const ids = Array.from({ length: 6 }, (_, index) => `person-${index}`);
    const tone = personTones({ members: people(...ids), covers: [] });
    expect(new Set(ids.map(tone)).size).toBe(6);
    expect(personTones({ members: people(...ids), covers: covers("seventh") })("seventh")).toEqual(expect.any(String));
  });

  it("never uses red, which means nobody", () => {
    const look = personLook({ members: people("ana"), covers: [] })("ana");
    expect(Object.values(look).join(" ")).not.toMatch(/destructive|failure|red/);
  });
});
