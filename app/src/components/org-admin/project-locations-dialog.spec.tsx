import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { setProjectLocationRestrictions } from "@/actions/project-locations";
import { ProjectLocationsDialog } from "./project-locations-dialog";

const getRestrictions = jest.fn();
jest.mock("@/actions/project-locations", () => ({
  getProjectLocationRestrictions: (...args: unknown[]) => getRestrictions(...args),
  setProjectLocationRestrictions: jest.fn(),
}));
jest.mock("@/hooks/use-locations", () => ({
  useLocations: () => ({ locations: [], isLoading: false }),
  useLocationInvalidation: () => ({ invalidateAll: jest.fn() }),
}));
jest.mock("sonner", () => ({ toast: { error: jest.fn(), success: jest.fn() } }));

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
