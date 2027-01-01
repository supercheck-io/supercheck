import { statusPageCanonicalUrl } from "./canonical-url";

const before = { ...process.env };
beforeEach(() => Object.assign(process.env, { APP_URL: "https://app.example.com", STATUS_PAGE_DOMAIN: "pages.example.com" }));
afterAll(() => { process.env = before; });

it("gives one address per page, whichever name it was opened under", () => {
  const page = { subdomain: "abc123", address: "harbor-goods", customDomain: "status.harborgoods.com", customDomainVerified: false };
  expect(statusPageCanonicalUrl(page)).toBe("https://harbor-goods.pages.example.com");
  expect(statusPageCanonicalUrl(page, "/incidents/i1")).toBe("https://harbor-goods.pages.example.com/incidents/i1");
  expect(statusPageCanonicalUrl({ ...page, address: null })).toBe("https://abc123.pages.example.com");
  expect(statusPageCanonicalUrl({ ...page, customDomainVerified: true })).toBe("https://status.harborgoods.com");
});
