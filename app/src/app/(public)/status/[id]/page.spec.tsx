/** @jest-environment node */
jest.mock("@/components/status-pages/public-status-page", () => ({ PublicStatusPage: () => null }));
jest.mock("@/actions/get-public-status-page", () => ({ getPublicStatusPage: jest.fn(async () => ({ success: true, statusPage: { id: "p", name: "n" } })) }));
jest.mock("@/actions/get-public-status-page-by-subdomain", () => ({ getPublicStatusPageBySubdomain: jest.fn() }));
jest.mock("@/actions/get-public-components", () => ({ getPublicComponents: jest.fn() }));
jest.mock("@/actions/get-public-incidents", () => ({ getPublicIncidents: jest.fn() }));
jest.mock("@/lib/feature-flags", () => ({ isStatusPageBrandingHidden: () => false }));
jest.mock("next/navigation", () => ({ notFound: jest.fn() }));
import { getPublicComponents } from "@/actions/get-public-components";
import { getPublicIncidents } from "@/actions/get-public-incidents";
import { getPublicStatusPage } from "@/actions/get-public-status-page";
import PublicStatusPagePage from "./page";

const params = Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" });

it.each([
  ["components", { success: false, components: [] }, { success: true, incidents: [] }],
  ["incidents", { success: true, components: [] }, { success: false, incidents: [] }],
])("does not render an all-clear page when the %s fetch failed", async (_n, comps, incs) => {
  (getPublicComponents as jest.Mock).mockResolvedValue(comps);
  (getPublicIncidents as jest.Mock).mockResolvedValue(incs);
  await expect(PublicStatusPagePage({ params })).rejects.toThrow(/temporarily unavailable/i);
});

it("sends the browser only the fields the page renders, and no unneeded ids", async () => {
  const pageId = "018f2f01-0000-7000-8000-0000000000a1";
  const componentId = "018f2f01-0000-7000-8000-0000000000a2";
  const incidentId = "018f2f01-0000-7000-8000-0000000000a3";
  const updateId = "018f2f01-0000-7000-8000-0000000000a4";
  const now = new Date("2026-11-24T05:00:00Z");

  (getPublicStatusPage as jest.Mock).mockResolvedValueOnce({
    success: true,
    statusPage: {
      id: pageId, name: "Acme", subdomain: "acme", status: "published", headline: null,
      pageDescription: null, supportUrl: null, timezone: "UTC", language: "en",
      customDomain: "status.acme.com", customDomainVerified: true,
      faviconLogo: null, transactionalLogo: null, createdAt: now, updatedAt: now,
    },
  });
  (getPublicComponents as jest.Mock).mockResolvedValueOnce({
    success: true,
    components: [{
      id: componentId, name: "API", description: null, status: "operational", showcase: true,
      onlyShowIfDegraded: false, position: 1, createdAt: now, updatedAt: now, monitored: false, dailyMetrics: [],
    }],
  });
  (getPublicIncidents as jest.Mock).mockResolvedValueOnce({
    success: true,
    incidents: [{
      id: incidentId, name: "Outage", status: "resolved", impact: "major", createdAt: now, resolvedAt: now,
      updatedAt: now, affectedComponentsCount: 1,
      affectedComponents: [{ id: componentId, name: "API", newStatus: "major_outage" }],
      latestUpdate: { id: updateId, body: "Fixed", status: "resolved", createdAt: now },
    }],
  });

  const element = await PublicStatusPagePage({ params: Promise.resolve({ id: pageId }) });
  const json = JSON.stringify(element.props);

  // The update id and the owner's custom-domain/publication setup never reach the browser.
  expect(json).not.toContain(updateId);
  for (const value of ["status.acme.com", "published", '"subdomain"', '"position"']) {
    expect(json).not.toContain(value);
  }
  // Only the ids a browser action needs remain (status page, component, incident).
  expect(new Set(json.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? [])).toEqual(
    new Set([pageId, componentId, incidentId]),
  );
});
