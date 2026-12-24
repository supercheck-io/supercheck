jest.mock("@/utils/db", () => ({ db: {} }));

import { redact } from "./native-evidence-collector";

describe("redact", () => {
  it("removes bearer tokens and quoted secret values completely", () => {
    const out = redact(
      JSON.stringify({
        Authorization: "Bearer sk_live_abc123",
        password: "p@ss word",
        Cookie: "session=abc; other=1",
        token: "t0k3n",
      })
    );
    for (const secret of ["sk_live_abc123", "p@ss word","session=abc", "t0k3n"]) {
      expect(out).not.toContain(secret);
    }
  });

  it("removes basic credentials", () => {
    expect(redact("Basic dXNlcjpwYXNz")).not.toContain("dXNlcjpwYXNz");
  });

  it.each([
    ["a database URL", "postgres://app:Sup3rS3cret@db.internal:5432/shop", "Sup3rS3cret"],
    ["a GitHub token", `git push with ghp_${"a1".repeat(18)}`, "ghp_"],
    ["a payment key", `sk_live_${"4e".repeat(12)}`, "sk_live_"],
    ["a cloud key", `AKIA${"ABCD1234".repeat(2)}`, "AKIA"],
  ])("removes %s without a field name", (_name, text, secret) => {
    expect(redact(`failed: ${text}`)).not.toContain(secret);
  });

  it("keeps non-secret fields", () => {
    expect(redact('{"method":"GET"}')).toContain('"method":"GET"');
  });
});
