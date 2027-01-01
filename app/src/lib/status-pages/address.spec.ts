import { readdirSync } from "node:fs";
import { join } from "node:path";

import { ADDRESS_FORMAT_MESSAGE, ADDRESS_RESERVED_MESSAGE, addressAlternatives, addressFromTitle, addressProblem, canChooseAddress, suggestedAddress } from "./address";

describe("addressProblem", () => {
  it.each(["app-login", "acme-login", "sign-in-acme", "verify-acme", "super-check", "super-admin", "billing-support", "billing--support", "trust-center-login", "status-app"])("keeps back %s, which looks like ours or like a sign-in page", (name) =>
    expect(addressProblem(name)).toBe(ADDRESS_RESERVED_MESSAGE),
  );
  it.each(["acme-status", "acme-api", "acme-security", "loginext", "status-acme"])("lets a company name stand next to a common word: %s", (name) => expect(addressProblem(name)).toBeNull());
  it.each(["acme", "abc", "a1-b2", "9lives", "a".repeat(40)])("accepts %s", (name) => expect(addressProblem(name)).toBeNull());
  it.each(["", "ab", "a".repeat(41), "Acme", "-acme", "acme-", "ac_me", "acme.io", "acmé", "ac me", "acme\n"])("refuses the form of %j", (name) =>
    expect(addressProblem(name)).toBe(ADDRESS_FORMAT_MESSAGE),
  );
  it.each(["app", "www", "login", "staging", "custom-domain", "my-supercheck", "xn--acme-abc", "0123456789abcdef0123456789abcdef", "01234567-89ab-cdef-0123-456789abcdef"])(
    "reserves %s",
    (name) => expect(addressProblem(name)).toBe(ADDRESS_RESERVED_MESSAGE),
  );
  it("reserves the names the server passes in", () => expect(addressProblem("tower", ["tower"])).toBe(ADDRESS_RESERVED_MESSAGE));
});

describe("addressFromTitle", () => {
  it.each([
    ["Acme Status", "acme-status"],
    ["  Crème & Brûlée!  ", "creme-brulee"],
    ["日本", ""],
    ["A", ""],
    [`${"a".repeat(39)} status`, "a".repeat(39)],
  ])("turns %j into %j", (title, name) => expect(addressFromTitle(title)).toBe(name));
});

it("offers alternatives that are valid addresses themselves, also for the longest and for reserved names", () => {
  expect(addressAlternatives("acme").slice(0, 2)).toEqual(["acme-status", "acme-2"]);
  for (const name of ["a".repeat(40), "portal", `${"a".repeat(32)}-bbbb`]) {
    const names = addressAlternatives(name);
    expect(names.length).toBeGreaterThan(0);
    for (const candidate of names) expect(addressProblem(candidate)).toBeNull();
  }
});

it("suggests only an address that can be used", () => {
  expect(suggestedAddress("acme.example status")).toBe("acme-example-status");
  expect(suggestedAddress("app.dev status")).toBe("app-dev-status-2");
  expect(suggestedAddress("日本")).toBe("");
});

it("keeps the pages next to status pages back, since the address would open those", () => {
  const routes = readdirSync(join(__dirname, "../../app/(public)/status")).filter((name) => !name.startsWith("["));
  expect(routes.length).toBeGreaterThan(0);
  for (const name of routes) expect(addressProblem(name)).not.toBeNull();
});

it("needs a real domain", () => {
  for (const domain of ["example.com", "status.example.com"]) expect(canChooseAddress(domain)).toBe(true);
  for (const domain of [undefined, "", "localhost", "app.localhost", "10.0.0.1", "::1", "intranet"]) expect(canChooseAddress(domain)).toBe(false);
});
