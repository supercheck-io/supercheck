import { publicStatusPageName } from "./public-name";

it.each([
  [{ name: "Acme internal", headline: "Acme Status" }, "Acme Status"],
  [{ name: "Acme internal", headline: null }, "Acme internal"],
  [{ name: "Acme internal", headline: "  " }, "Acme internal"],
  [{ name: "Acme internal" }, "Acme internal"],
])("shows the headline to the public and falls back to the title: %j", (page, expected) => {
  expect(publicStatusPageName(page)).toBe(expected);
});
