import { parseInviteEmails } from "./member";

describe("parseInviteEmails", () => {
  it("splits a pasted list, drops repeats whatever their case and names what is not an address", () => {
    expect(parseInviteEmails(" A@x.com,b@x.com;\n<a@X.com>\t bob, c@x ")).toEqual({
      emails: ["a@x.com", "b@x.com"],
      invalid: ["bob", "c@x"],
    });
    expect(parseInviteEmails("  \n ")).toEqual({ emails: [], invalid: [] });
  });
});
