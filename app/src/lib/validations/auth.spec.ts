import { nameSchema } from "./auth";

const accepts = (name: unknown) => nameSchema.safeParse(name).success;

describe("nameSchema", () => {
  it.each(["Jane Doe", "José Müller", "Zoë O'Brien", "Siân O’Neill", "Jean-Luc Picard", "Nguyễn Thị Ánh", "Jose\u0301 Mu\u0308ller", "李小龍", "अमित शर्मा", "محمد علي", "John Smith Jr.", "J.R.R. Tolkien", "Smith, Anna", "Anna 2", "Ops (Berlin)", "Marcel·la Puig", "علی\u200cرضا"])(
    "accepts %s",
    (name) => expect(accepts(name)).toBe(true),
  );

  it.each(["", "   ", "\n\t", "- -", "''", "J", "42", "Jane <b>", "visit evil.example", "Prize at bit.ly", "http://evil", "a@evil", "evil。com", "Jane\nBcc", "evil.\u200dcom",  "a".repeat(101), "a".repeat(3000)])(
    "refuses %p",
    (name) => expect(accepts(name)).toBe(false),
  );

  it("drops spaces around the name", () => {
    expect(nameSchema.parse("  Grace Hopper ")).toBe("Grace Hopper");
  });
});
