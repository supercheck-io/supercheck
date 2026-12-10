import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { LocationConfigSection } from "./location-config-section";

const base = { flag: null, coordinates: null, isEnabled: true, isDefault: false, supportsK6: true, sortOrder: 0, region: "R" };
const locations = [
  { ...base, id: "1", code: "eu-central", name: "EU Central", supportsMonitors: false, supportsBrowser: true },
  { ...base, id: "2", code: "us-east", name: "US East", supportsMonitors: true, supportsBrowser: false },
];

// The globe map libraries are ESM-only and irrelevant to the picker rules.
jest.mock("d3-geo", () => {
  const projection = { fitExtent: () => projection, precision: () => projection };
  return { geoNaturalEarth1: () => projection, geoGraticule10: () => ({}), geoPath: () => () => null };
});
jest.mock("topojson-client", () => ({ feature: () => ({ type: "FeatureCollection", features: [] }) }));
jest.mock("world-atlas/land-110m.json", () => ({ objects: {} }), { virtual: true });
jest.mock("@/hooks/use-locations", () => ({
  useAvailableLocations: () => ({ locations, isLoading: false }),
}));

const config = { enabled: true, locations: ["us-east"], threshold: 50, strategy: "majority" as const };
const unavailable = (kind: string) => `${kind} checks are not available in this region.`;

it("shows an uptime-disabled region as unselectable for uptime monitors", () => {
  const onChange = jest.fn();
  render(<LocationConfigSection value={config} onChange={onChange} monitorType="http_request" />);
  expect(screen.getByText(unavailable("Uptime"))).toBeInTheDocument();
  fireEvent.click(screen.getByText("EU Central"));
  expect(onChange).not.toHaveBeenCalled();
});

it("keeps a saved uptime-disabled selection deselectable and says checks do not run there", () => {
  const onChange = jest.fn();
  render(
    <LocationConfigSection
      value={{ ...config, locations: ["us-east", "eu-central"] }}
      onChange={onChange}
      monitorType="website"
    />,
  );
  expect(screen.getByText(/Uptime checks are not available in this region\. Checks do not run here\./)).toBeInTheDocument();
  fireEvent.click(screen.getByText("EU Central"));
  expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ locations: ["us-east"] }));
});

it("judges synthetic monitors by the browser capability, not the uptime one", () => {
  const onChange = jest.fn();
  render(<LocationConfigSection value={{ ...config, locations: ["eu-central"] }} onChange={onChange} monitorType="synthetic_test" />);
  expect(screen.getByText(unavailable("Browser"))).toBeInTheDocument();
  expect(screen.queryByText(unavailable("Uptime"))).not.toBeInTheDocument();
  fireEvent.click(screen.getByText("US East"));
  expect(onChange).not.toHaveBeenCalled();
});
