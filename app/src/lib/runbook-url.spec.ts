import { encodeForChatLink, parseRunbookUrl, RUNBOOK_URL_MAX, runbookLabel, safeRunbookUrl } from "./runbook-url";

it("keeps a trimmed https address and treats empty as none", () => {
  expect(parseRunbookUrl("  https://wiki.example.com/a?b=1#c ")).toBe("https://wiki.example.com/a?b=1#c");
  for (const none of [undefined, null, "", "   "]) expect(parseRunbookUrl(none)).toBeUndefined();
});

it.each([
  "http://wiki.example.com", "javascript:alert(1)", "data:text/html,x", "//wiki.example.com", "wiki.example.com",
  "https://user:pass@wiki.example.com", "https://user@wiki.example.com", "https://", "https://wiki.example.com/a b",
  "https://wiki.example.com/\nnext", 'https://wiki.example.com/"onclick', "https://wiki.example.com/<x>", "https:wiki",
  `https://wiki.example.com/${"a".repeat(RUNBOOK_URL_MAX)}`, 5,
])("refuses %j", (value) => {
  expect(parseRunbookUrl(value)).toBeNull();
  expect(safeRunbookUrl(value)).toBeUndefined();
});

it("encodes what would end a chat link, and names the check only among several", () => {
  expect(encodeForChatLink("https://a.example/(x)|y")).toBe("https://a.example/%28x%29%7Cy");
  const link = { name: "Orders", url: "https://a.example" };
  expect(runbookLabel(link, 1)).toBe("Open runbook");
  expect(runbookLabel(link, 2)).toBe("Open runbook: Orders");
});

it("refuses invisible characters and an address too long once escaped for chat", () => {
  expect(parseRunbookUrl("https://example.com/\u202Egpj")).toBeNull();
  // Half a character: the database refuses to store it.
  expect(parseRunbookUrl("https://example.com/\uD800")).toBeNull();
  expect(parseRunbookUrl("https://example.com/😀")).toBe("https://example.com/😀");
  expect(parseRunbookUrl(`https://example.com/${"(".repeat(200)}`)).toBeNull();
});
