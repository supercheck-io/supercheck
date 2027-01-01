import { addressFromTitle, addressProblem, similarAddresses } from "./address";

it.each(["abc", "harbor-goods", "harbor42", "3m-health", "a".repeat(40), "acme-login"])("accepts %s", (address) => expect(addressProblem(address)).toBeNull());

it.each([
  ["ab", "Use 3 to 40 characters"],
  ["a".repeat(41), "Use 3 to 40 characters"],
  ["Harbor", "Use only small letters, digits and hyphens"],
  ["my_shop", "Use only small letters, digits and hyphens"],
  ["a.b.c", "Use only small letters, digits and hyphens"],
  ["-shop", "Start and end with a letter or a digit"],
  ["shop-", "Start and end with a letter or a digit"],
  // Host names, routes beside the pages, and words that could trick people, also written differently.
  ...["app", "www", "docs", "api", "status", "staging", "staging2", "mail", "cname", "ns1", "verify", "custom-domain", "login", "log-in", "sign-in", "billing", "support", "security", "supercheck", "my-supercheck", "super-check-help"].map((name) => [name, "This address is reserved. Choose another one"]),
  // A browser shows this one in other letters.
  ["xn--80ak6aa92e", "This address is reserved. Choose another one"],
  // The generated address of some page.
  ["f134b5f9f2b048069deaf7cfb924a0b3", "This address is reserved. Choose another one"],
  ["f134b5f9-f2b0-4806-9dea-f7cfb924a0b3", "This address is reserved. Choose another one"],
])("refuses %s", (address, problem) => expect(addressProblem(address)).toBe(problem));

it.each([
  ["Harbor Goods", "harbor-goods"],
  ["  Café d'Été — Status! ", "cafe-dete-status"],
  ["ステータス", ""],
  [`${"long ".repeat(7)}longer title`, "long-long-long-long-long-long-long-longe"],
  [`${"a".repeat(39)} b`, "a".repeat(39)],
])("turns the title %s into %s", (title, address) => expect(addressFromTitle(title)).toBe(address));

it("suggests names that are themselves valid", () => {
  expect(similarAddresses("harbor-goods").slice(0, 2)).toEqual(["harbor-goods-status", "harbor-goods-2"]);
  const long = similarAddresses("a".repeat(40));
  expect(long[0]).toBe(`${"a".repeat(33)}-status`);
  // "login2" reads like "login".
  expect(similarAddresses("login")).toEqual(["login-status"]);
  expect(similarAddresses("supercheck")).toEqual([]);
});
