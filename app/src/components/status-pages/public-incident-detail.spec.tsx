import { render, screen } from "@testing-library/react";
import { PublicIncidentDetail } from "./public-incident-detail";

jest.mock("./use-status-page-favicon", () => ({ useStatusPageFavicon: jest.fn() }));
jest.mock("./subscribe-dialog", () => ({ SubscribeDialog: ({ incident }: { incident?: { name: string } }) => <span>subscribe to {incident?.name}</span> }));

it("renders the maintenance window of a scheduled incident", () => {
  const incident = { id: "m1", name: "DB upgrade", status: "scheduled" as const, impact: "none" as const, createdAt: new Date(), resolvedAt: null, updates: [], scheduledFor: new Date("2030-01-05T02:00:00Z"), scheduledUntil: new Date("2030-01-05T04:00:00Z") };
  render(<PublicIncidentDetail incident={incident} idOrSubdomain="page" />);
  expect(screen.getByText(/Jan 5, 2030, 2:00\s–\s4:00\sAM\sUTC/)).toBeInTheDocument();
});

it("shows a finished maintenance window once, without separate start and resolved times", () => {
  const incident = { id: "m2", name: "DB upgrade", status: "resolved" as const, impact: "minor" as const, createdAt: new Date("2030-01-05T02:00:00Z"), resolvedAt: new Date("2030-01-05T02:30:00Z"), updates: [], scheduledFor: new Date("2030-01-05T02:00:00Z"), scheduledUntil: new Date("2030-01-05T02:30:00Z") };
  render(<PublicIncidentDetail incident={incident} idOrSubdomain="page" />);
  expect(screen.getByText(/Jan 5, 2030, 2:00\s–\s2:30\sAM\sUTC/)).toBeInTheDocument();
  expect(screen.queryByText(/Resolved Jan 5/)).toBeNull();
});

it("shows times in the status page's time zone, as its emails do", () => {
  const incident = { id: "i2", name: "Login errors", status: "investigating" as const, impact: "major" as const, createdAt: new Date("2030-01-05T02:00:00Z"), resolvedAt: null, updates: [{ id: "u1", status: "investigating" as const, body: "Looking", createdAt: new Date("2030-01-05T02:00:00Z") }] };
  render(<PublicIncidentDetail incident={incident} idOrSubdomain="page" timeZone="Asia/Kolkata" />);
  expect(screen.getAllByText(/07:30 AM GMT\+5:30/).length).toBeGreaterThan(0);
  expect(screen.queryByText(/02:00 AM UTC/)).toBeNull();
});

describe("follow this incident", () => {
  const open = { id: "i1", name: "Login errors", status: "investigating" as const, impact: "major" as const, createdAt: new Date(), resolvedAt: null, updates: [] };
  const settings = { id: "p1", name: "Acme", allowPageSubscribers: true, allowIncidentSubscribers: true, allowEmailSubscribers: true };

  it("offers Subscribe on an open incident of a public page that allows incident subscribers", () => {
    render(<PublicIncidentDetail incident={open} idOrSubdomain="page" subscription={settings} isPublicView />);
    expect(screen.getByText("subscribe to Login errors")).toBeInTheDocument();
  });

  it.each([
    ["resolved", { ...open, status: "resolved" as const, resolvedAt: new Date() }, settings],
    ["incident subscriptions off", open, { ...settings, allowIncidentSubscribers: false }],
    ["page subscriptions off", open, { ...settings, allowPageSubscribers: false }],
    ["the in-app preview", open, undefined],
  ])("hides it for %s", (_, incident, subscription) => {
    render(<PublicIncidentDetail incident={incident} idOrSubdomain="page" subscription={subscription} />);
    expect(screen.queryByText(/subscribe to/)).not.toBeInTheDocument();
  });
});

it("labels maintenance as maintenance, not as an impact level or a fix being monitored", () => {
  const incident = { id: "m3", name: "Deploy", status: "resolved" as const, impact: "minor" as const, createdAt: new Date("2030-01-05T02:00:00Z"), resolvedAt: new Date("2030-01-05T02:10:00Z"), scheduledFor: new Date("2030-01-05T02:00:00Z"), scheduledUntil: new Date("2030-01-05T02:10:00Z"), updates: [{ id: "u1", status: "monitoring" as const, body: "In progress", createdAt: new Date("2030-01-05T02:00:00Z") }] };
  render(<PublicIncidentDetail incident={incident} idOrSubdomain="page" />);
  expect(screen.getByText("Maintenance")).toBeInTheDocument();
  expect(screen.queryByText(/Minor/)).toBeNull();
  expect(screen.getByText("Under Maintenance")).toBeInTheDocument();
  expect(screen.queryByText("Monitoring")).toBeNull();
});

describe("page branding", () => {
  const incident = { id: "b1", name: "Login errors", status: "investigating" as const, impact: "major" as const, createdAt: new Date(), resolvedAt: null, updates: [] };

  it("takes the owner's custom background and text colours, like the page", () => {
    const { container } = render(<PublicIncidentDetail incident={incident} idOrSubdomain="page" branding={{ cssBodyBackgroundColor: "#101820", cssFontColor: "#f2f2f2" }} />);
    const root = container.firstChild as HTMLElement;
    expect(root).toHaveAttribute("data-sp-branded");
    expect(root.style.backgroundColor).toBe("rgb(16, 24, 32)");
    expect(root.style.getPropertyValue("--sp-fg")).toBe("#f2f2f2");
    expect(container.querySelector("style")?.textContent).toContain("[data-sp-branded] .sp-fg");
  });

  it("keeps the light and dark theme when the owner set no custom background", () => {
    const { container } = render(<PublicIncidentDetail incident={incident} idOrSubdomain="page" branding={{ cssBodyBackgroundColor: "#ffffff" }} />);
    expect(container.firstChild).not.toHaveAttribute("data-sp-branded");
    expect(container.querySelector("style")).toBeNull();
  });
});

it("labels the impact so that it reads right in every language", () => {
  const incident = { id: "g1", name: "Login errors", status: "investigating" as const, impact: "minor" as const, createdAt: new Date(), resolvedAt: null, updates: [] };
  render(<PublicIncidentDetail incident={incident} idOrSubdomain="page" language="de" />);
  expect(screen.getByText("Auswirkung: Gering")).toBeInTheDocument();
});
