import { render, screen } from "@testing-library/react";
import { LocationConfigSection } from "./location-config-section";

jest.mock("d3-geo", () => {
  const projection = Object.assign(() => [0, 0], { fitExtent: () => projection, fitSize: () => projection, scale: () => projection, translate: () => projection, rotate: () => projection, precision: () => projection });
  return { geoGraticule10: () => null, geoNaturalEarth1: () => projection, geoPath: () => () => "" };
});
jest.mock("topojson-client", () => ({ feature: () => ({ type: "FeatureCollection", features: [] }) }));
jest.mock("@/hooks/use-locations", () => ({
  useAvailableLocations: () => ({ isLoading: false, locations: [
    { code: "us-east", name: "US East", region: "Virginia", flag: "", coordinates: { lat: 39, lng: -77 }, online: true },
    { code: "eu-central", name: "EU Central", region: "Germany", flag: "", coordinates: { lat: 50, lng: 12 }, online: false },
  ] }),
}));

const show = () => render(<LocationConfigSection value={{ enabled: true, locations: ["us-east", "eu-central"], threshold: 50, strategy: "majority" }} onChange={jest.fn()} />);

it("names each location's checkbox", () => {
  show();
  expect(screen.getAllByRole("checkbox")).toHaveLength(2);
  expect(screen.getByRole("checkbox", { name: /US East/ })).toBeInTheDocument();
});

it("names the aggregation strategy", () => {
  show();
  expect(screen.getByRole("combobox", { name: /Aggregation Strategy/ })).toBeInTheDocument();
});

it("says in text that a location is offline", () => {
  show();
  expect(screen.getByText(/offline/i)).toBeInTheDocument();
});
