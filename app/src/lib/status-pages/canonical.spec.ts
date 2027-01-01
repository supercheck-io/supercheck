import { canonicalStatusPage } from "./canonical";

const page = { subdomain: "a".repeat(32), address: "acme", customDomain: "status.acme.test", customDomainVerified: true };
const env = process.env;
const url = (over: Partial<Omit<typeof page, "address"> & { address: string | null }>, path?: string) => canonicalStatusPage({ ...page, ...over }, path).alternates?.canonical;

beforeEach(() => {
  process.env = { ...env, SELF_HOSTED: "true", STATUS_PAGE_DOMAIN: "example.test", APP_URL: "https://app.example.test" };
  delete process.env.NEXT_PUBLIC_APP_URL;
});
afterAll(() => {
  process.env = env;
});

it("prefers the verified custom domain, then the address, then the random subdomain", () => {
  expect(url({}, "/incidents/1")).toBe("https://status.acme.test/incidents/1");
  expect(url({ customDomainVerified: false })).toBe("https://acme.example.test");
  expect(url({ customDomainVerified: false, address: null })).toBe(`https://${"a".repeat(32)}.example.test`);
});

it("says nothing without a status page domain", () => {
  delete process.env.STATUS_PAGE_DOMAIN;
  expect(url({ customDomainVerified: false })).toBeUndefined();
});
