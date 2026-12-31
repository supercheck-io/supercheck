/** @jest-environment node */
// The real lookups run; only the database is replaced.
const mockFindFirst = jest.fn();
const mockFindIncident = jest.fn();
jest.mock("@/utils/db", () => ({ db: { query: { statusPages: { findFirst: (...a: unknown[]) => mockFindFirst(...a) }, incidents: { findFirst: (...a: unknown[]) => mockFindIncident(...a) } } } }));
jest.mock("@/components/status-pages/public-incident-detail", () => ({ PublicIncidentDetail: () => null }));
jest.mock("@/components/status-pages/public-status-page", () => ({ PublicStatusPage: () => null }));
jest.mock("@/actions/get-public-components", () => ({ getPublicComponents: jest.fn() }));
jest.mock("@/actions/get-public-incidents", () => ({ getPublicIncidents: jest.fn() }));
jest.mock("@/lib/feature-flags", () => ({ isStatusPageBrandingHidden: () => false }));
jest.mock("next/headers", () => ({ headers: jest.fn(async () => new Headers({ host: "status.acme.com" })) }));
jest.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("404: this status page doesn't exist or has been removed");
  },
}));
import CustomDomainStatusPage from "../custom-domain/[hostname]/page";
import CustomDomainIncidentPage from "../custom-domain/[hostname]/incidents/[incidentId]/page";
import PublicIncidentPage from "./incidents/[incidentId]/page";
import PublicStatusPagePage from "./page";

const incidentId = "018f2f01-0000-7000-8000-0000000000a3";
const byAddress = () => PublicStatusPagePage({ params: Promise.resolve({ id: "acme" }) });
const byOwnDomain = () => CustomDomainStatusPage({ params: Promise.resolve({ hostname: "status.acme.com" }) });
const pages: [string, () => Promise<unknown>][] = [["its own address", byAddress], ["a custom domain", byOwnDomain],
  ["an incident page", () => PublicIncidentPage({ params: Promise.resolve({ id: "acme", incidentId }) })],
  ["an incident page of a custom domain", () => CustomDomainIncidentPage({ params: Promise.resolve({ hostname: "status.acme.com", incidentId }) })],
];

beforeEach(() => {
  jest.spyOn(console, "error").mockImplementation(() => {});
  mockFindFirst.mockReset();
});

it.each(pages)("control: a page that does not exist answers 404 on %s", async (_name, open) => {
  mockFindFirst.mockResolvedValue(undefined);
  await expect(open()).rejects.toThrow(/^404/);
});

it.each(pages)("does not tell visitors that the page was removed when the database did not answer, on %s", async (_name, open) => {
  mockFindFirst.mockRejectedValue(new Error("Connection terminated unexpectedly"));
  const error = await open().then(() => null, (thrown: Error) => thrown);
  expect(mockFindFirst).toHaveBeenCalled();
  expect(error?.message ?? "").not.toMatch(/^404/);
});

it.each(pages.slice(2))("tells a missing incident from one that could not be read, on %s", async (_name, open) => {
  mockFindFirst.mockResolvedValue({ id: "018f2f01-0000-7000-8000-0000000000a1", name: "Acme", language: "en" });
  mockFindIncident.mockResolvedValue(undefined);
  await expect(open()).rejects.toThrow(/^404/);
  mockFindIncident.mockRejectedValue(new Error("Connection terminated unexpectedly"));
  await expect(open()).rejects.toThrow("Connection terminated unexpectedly");
});
