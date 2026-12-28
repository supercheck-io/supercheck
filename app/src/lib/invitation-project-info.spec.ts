import { listedInvitations, invitedProjectIds } from "./invitation-project-info";

describe("invitedProjectIds", () => {
  it("reads a list, and the JSON text of older invitations, without blanks, repeats or non-text", () => {
    expect(invitedProjectIds(["a", " a ", "", 1, null, "b"])).toEqual(["a", "b"]);
    expect(invitedProjectIds('["a","b"]')).toEqual(["a", "b"]);
  });

  it.each([null, undefined, "", "not json", "{}", {}])("is empty for %p", (value) => {
    expect(invitedProjectIds(value)).toEqual([]);
  });
});

describe("listedInvitations", () => {
  const row = (email: string, status: string) => ({ email, status });
  it("lists open and expired invitations, and a declined one until its address is invited again or joins", () => {
    const list = [
      row("again@x.io", "pending"), row("Again@x.io", "rejected"),
      row("joined@x.io", "rejected"), row("cleared@x.io", "cancelled"), row("cleared@x.io", "rejected"),
      row("no@x.io", "rejected"), row("no@x.io", "rejected"), row("old@x.io", "expired"), row("in@x.io", "accepted"),
    ];
    expect(listedInvitations(list, ["Joined@x.io"])).toEqual([
      row("again@x.io", "pending"), row("no@x.io", "rejected"), row("old@x.io", "expired"),
    ]);
  });
});
