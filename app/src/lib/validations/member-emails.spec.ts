import { parseInviteEmails } from "./member";

describe("parseInviteEmails", () => {
  it("splits a pasted list, drops repeats whatever their case and names what is not an address", () => {
    expect(parseInviteEmails(" A@x.com,b@x.com;\n<a@X.com>\t bob, c@x ")).toEqual({
      emails: ["a@x.com", "b@x.com"],
      invalid: ["bob", "c@x"],
    });
    expect(parseInviteEmails("  \n ")).toEqual({ emails: [], invalid: [] });
  });

  it.each([
    ["names with spaces", "Sam Ortiz <sam@acme.io>, Dana <dana@acme.io>", ["sam@acme.io", "dana@acme.io"]],
    ["a comma or an address in quotes", '"Ortiz, Sam" <sam@acme.io>; "old@acme.io" <dana@acme.io>', ["sam@acme.io", "dana@acme.io"]],
    ["one per line, mixed with plain addresses", "Sam Ortiz <sam@acme.io>\nkim@acme.io lee@acme.io\nDana <dana@acme.io>", ["sam@acme.io", "kim@acme.io", "lee@acme.io", "dana@acme.io"]],
    ["a plain address right before a name", "kim@acme.io Sam Ortiz <sam@acme.io>", ["kim@acme.io", "sam@acme.io"]],
  ])("takes only the address from %s", (_, text, emails) => {
    expect(parseInviteEmails(text)).toEqual({ emails, invalid: [] });
  });

  it("still names a wrong address in brackets and a name without one", () => {
    expect(parseInviteEmails('Sam <sam@acme>, "Dana Lee", kim@acme.io')).toEqual({ emails: ["kim@acme.io"], invalid: ["sam@acme", "dana lee"] });
  });
});
