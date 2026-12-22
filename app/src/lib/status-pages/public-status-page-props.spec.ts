import {
  pickPublicStatusPage,
  toPublicStatusPageProps,
} from "./public-status-page-props";

const statusPageId = "018f2f01-0000-7000-8000-000000000001";
const componentId = "018f2f01-0000-7000-8000-000000000002";
const incidentId = "018f2f01-0000-7000-8000-000000000003";
const updateId = "018f2f01-0000-7000-8000-000000000004";

const statusPage = {
  id: statusPageId,
  name: "Acme",
  headline: null,
  pageDescription: null,
  supportUrl: null,
  timezone: "UTC",
  language: "en",
  createdAt: new Date("2026-01-01T00:00:00Z"),
  // Not rendered by the public page: owner setup and publication state stay on the server.
  updatedAt: new Date("2026-02-01T00:00:00Z"),
  subdomain: "acme",
  status: "published" as const,
  customDomain: "status.acme.com",
  customDomainVerified: true,
  cssBodyBackgroundColor: "#ffffff",
  cssFontColor: "#333333",
  cssLightFontColor: "#666666",
  cssGreens: "#2ecc71",
  cssYellows: "#f1c40f",
  cssOranges: "#e67e22",
  cssBlues: "#3498db",
  cssReds: "#e74c3c",
  cssBorderColor: "#ecf0f1",
  cssGraphColor: "#123456",
  cssLinkColor: "#654321",
  cssNoData: "#bdc3c7",
  faviconLogo: null,
  transactionalLogo: null,
  heroCover: "hero.png",
  allowPageSubscribers: true,
  allowIncidentSubscribers: true,
  allowEmailSubscribers: true,
  allowWebhookSubscribers: true,
  allowSlackSubscribers: true,
  allowRssFeed: true,
};

const components = [
  {
    id: componentId,
    name: "API",
    description: null,
    status: "operational" as const,
    showcase: true,
    onlyShowIfDegraded: false,
    position: 3,
    startDate: null,
    aggregationMethod: "worst_case",
    failureThreshold: 1,
    createdAt: new Date("2026-01-02T00:00:00Z"),
    updatedAt: new Date("2026-02-02T00:00:00Z"),
    monitored: false,
    dailyMetrics: [],
    noRecentData: false,
  },
];

const incidents = [
  {
    id: incidentId,
    name: "Checkout errors",
    status: "resolved" as const,
    impact: "major" as const,
    impactOverride: "critical",
    body: "internal root cause",
    scheduledFor: null,
    scheduledUntil: null,
    shortlink: null,
    monitoringAt: null,
    resolvedAt: new Date("2026-03-01T01:00:00Z"),
    createdAt: new Date("2026-03-01T00:00:00Z"),
    updatedAt: new Date("2026-03-01T01:00:00Z"),
    affectedComponentsCount: 1,
    affectedComponents: [{ id: componentId, name: "API", newStatus: "major_outage" }],
    latestUpdate: {
      id: updateId,
      body: "Fixed",
      status: "resolved",
      displayAt: new Date("2026-03-01T01:00:00Z"),
      createdAt: new Date("2026-03-01T01:00:00Z"),
    },
    openIntervals: [["2026-03-01T00:00:00.000Z", "2026-03-01T01:00:00.000Z"]] as Array<[string, string | null]>,
  },
];

it("drops the ids and columns the public page never reads", () => {
  const json = JSON.stringify(toPublicStatusPageProps({ statusPage, components, incidents }));

  // The incident update id is a database id the page never uses (the list shows body + time only).
  expect(json).not.toContain(updateId);
  // Owner setup, publication state and internal monitoring config are not rendered.
  for (const value of ["status.acme.com", "hero.png", "published", "worst_case", '"position"', "shortlink", "#123456"]) {
    expect(json).not.toContain(value);
  }
  // No UUIDs beyond the ones kept for browser actions below.
  expect(new Set(json.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? [])).toEqual(
    new Set([statusPageId, componentId, incidentId]),
  );
});

it("keeps the fields the subscribe dialog, detail links and uptime bars read", () => {
  const props = toPublicStatusPageProps({ statusPage, components, incidents });

  // Subscribe + RSS/iCal target, and the incident detail link.
  expect(props.statusPage.id).toBe(statusPageId);
  expect(props.components[0].id).toBe(componentId);
  expect(props.incidents[0].id).toBe(incidentId);
  // Affected component id matches the incident to the component's bar.
  expect(props.incidents[0].affectedComponents).toEqual([{ id: componentId, newStatus: "major_outage" }]);
  // Open periods and the last change time drive the bars.
  expect(props.incidents[0].openIntervals).toEqual(incidents[0].openIntervals);
  expect(props.incidents[0].updatedAt).toEqual(incidents[0].updatedAt);
  expect(props.incidents[0].latestUpdate).toEqual({
    body: "Fixed",
    createdAt: incidents[0].latestUpdate.createdAt,
  });
  expect(props.statusPage.cssGreens).toBe("#2ecc71");
  expect(props.statusPage.createdAt).toEqual(statusPage.createdAt);
});

it("narrows a status page for the incident detail subscription settings", () => {
  expect(pickPublicStatusPage(statusPage)).not.toHaveProperty("customDomain");
  expect(pickPublicStatusPage(statusPage)).toMatchObject({
    id: statusPageId,
    name: "Acme",
    allowPageSubscribers: true,
    allowIncidentSubscribers: true,
  });
});

it("keeps the internal title out of the public payload when the page has a headline", () => {
  expect(pickPublicStatusPage({ ...statusPage, name: "Acme internal", headline: "Acme Status" }).name).toBe("Acme Status");
  expect(pickPublicStatusPage(statusPage).name).toBe("Acme");
});
