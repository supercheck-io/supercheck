import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { setProjectLocationRestrictions } from "@/actions/project-locations";
import { ProjectLocationsDialog } from "./project-locations-dialog";

const getRestrictions = jest.fn();
let mockLocations: { locations: object[]; isLoading: boolean; error: Error | null };
jest.mock("@/actions/project-locations", () => ({
  getProjectLocationRestrictions: (...args: unknown[]) => getRestrictions(...args),
  setProjectLocationRestrictions: jest.fn(),
}));
jest.mock("@/hooks/use-locations", () => ({
  useLocations: () => mockLocations,
  useLocationInvalidation: () => ({ invalidateAll: jest.fn() }),
}));
jest.mock("sonner", () => ({ toast: { error: jest.fn(), success: jest.fn() } }));

beforeEach(() => {
  jest.clearAllMocks();
  mockLocations = { locations: [], isLoading: false, error: null };
});

it("shows an error instead of loading forever when the server cannot be reached", async () => {
  getRestrictions.mockRejectedValue(new Error("offline"));
  render(<ProjectLocationsDialog open onOpenChange={jest.fn()} projectId="p1" projectName="Checkout" />);
  expect(await screen.findByText(/Failed to load restrictions/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /save/i })).toBeDisabled();
});

it("says so when the change could not be saved", async () => {
  getRestrictions.mockResolvedValue({ success: true, data: [] });
  jest.mocked(setProjectLocationRestrictions).mockRejectedValue(new Error("offline"));
  render(<ProjectLocationsDialog open onOpenChange={jest.fn()} projectId="p1" projectName="Checkout" />);
  const save = screen.getByRole("button", { name: /save/i });
  await waitFor(() => expect(save).toBeEnabled());
  fireEvent.click(save);
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Could not reach the server. Try again, or reload the page."));
  await waitFor(() => expect(save).toBeEnabled());
});

const eu = { id: "eu", code: "eu", name: "Europe", region: null, flag: null, isEnabled: true, isDefault: true };
const disabledOnly = { success: true, data: [{ locationId: "us", code: "us", name: "United States" }] };

it("does not turn a restriction to a disabled location into all locations", async () => {
  mockLocations.locations = [eu];
  getRestrictions.mockResolvedValue(disabledOnly);
  jest.mocked(setProjectLocationRestrictions).mockResolvedValue({ success: true });
  const onOpenChange = jest.fn();
  render(<ProjectLocationsDialog open onOpenChange={onOpenChange} projectId="p1" projectName="Checkout" />);
  await screen.findByText("United States");
  const save = screen.getByRole("button", { name: /save/i });
  fireEvent.click(save);

  expect(setProjectLocationRestrictions).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledWith("Every selected location is disabled. Select an enabled location, or choose All Locations.");
  expect(onOpenChange).not.toHaveBeenCalled();

  // Both ways out of the message work.
  fireEvent.click(screen.getByRole("checkbox", { name: /Europe/ }));
  fireEvent.click(save);
  await waitFor(() => expect(setProjectLocationRestrictions).toHaveBeenCalledWith("p1", ["eu"]));
  await waitFor(() => expect(save).toBeEnabled());
  fireEvent.click(screen.getByRole("checkbox", { name: /All Locations/ }));
  fireEvent.click(save);
  await waitFor(() => expect(setProjectLocationRestrictions).toHaveBeenLastCalledWith("p1", []));
});

it("blocks Save when the locations could not be loaded", async () => {
  mockLocations.error = new Error("HTTP 500");
  getRestrictions.mockResolvedValue(disabledOnly);
  render(<ProjectLocationsDialog open onOpenChange={jest.fn()} projectId="p1" projectName="Checkout" />);
  expect(await screen.findByText("Failed to load locations. Close and try again.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /save/i })).toBeDisabled();
});
