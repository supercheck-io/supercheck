import type { ComponentProps } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getSreServices } from "@/actions/sre-services";
import { ComponentFormDialog } from "./component-form-dialog";
import { updateComponent } from "@/actions/update-component";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("@/actions/create-component", () => ({ createComponent: jest.fn() }));
jest.mock("@/actions/update-component", () => ({ updateComponent: jest.fn() }));
jest.mock("@/actions/sre-services", () => ({
  getSreServices: jest.fn().mockResolvedValue({ success: true, services: [] }),
}));

jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ projectId: "p1" }) }));

type Props = ComponentProps<typeof ComponentFormDialog>;
const component: NonNullable<Props["component"]> = {
  id: "component", name: "API", description: "Public API", status: "operational", monitorId: null,
  monitorIds: ["m1"], monitors: [{ id: "m1", weight: 3 }], aggregationMethod: "worst_case", failureThreshold: 1,
  autoCreateIncidents: false, autoIncidentImpact: "major", autoIncidentNotify: true, serviceId: null,
  showcase: true, onlyShowIfDegraded: true, position: 0,
};
const monitors = [{ id: "m1", name: "Checkout", type: "http_request" }, { id: "m2", name: "Login", type: "http_request" }];
const withClient = (ui: React.ReactElement) => <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>;
const save = async (edit: () => void, over: Partial<typeof component> = {}) => {
  jest.mocked(updateComponent).mockReset().mockResolvedValue({ success: true, message: "" } as never);
  render(
    withClient(<ComponentFormDialog open onOpenChange={jest.fn()} statusPageId="page" component={{ ...component, ...over }} monitors={monitors} onSuccess={jest.fn()} />),
  );
  edit();
  fireEvent.click(screen.getByRole("button", { name: /update|save/i }));
  await waitFor(() => expect(updateComponent).toHaveBeenCalled());
  return jest.mocked(updateComponent).mock.calls[0][0];
};

// A monitor may have set the status, or a colleague another field, since the form was opened.
it("saves only what was changed", async () => {
  const sent = await save(() =>
    fireEvent.change(screen.getByLabelText("Title *"), { target: { value: "Public API v2" } }),
  );
  expect(sent).toEqual({ id: "component", statusPageId: "page", name: "Public API v2" });
});

it("clears the description", async () => {
  const sent = await save(() =>
    fireEvent.change(screen.getByLabelText(/^Description/), { target: { value: "" } }),
  );
  expect(sent).toEqual({ id: "component", statusPageId: "page", description: null });
});

it("sends the linked monitors with their weights", async () => {
  const sent = await save(
    () => fireEvent.click(screen.getByRole("button", { name: /remove checkout/i })),
    { monitorIds: ["m1", "m2"], monitors: [{ id: "m1", weight: 3 }, { id: "m2", weight: 2 }] },
  );
  expect(sent).toEqual({ id: "component", statusPageId: "page", monitorIds: ["m2"], monitorWeights: { m1: 3, m2: 2 } });
});

// Nothing sets the status any more, so a Down from the removed monitor would stay.
it("saves the status shown when the last monitor is removed", async () => {
  const sent = await save(() =>
    fireEvent.click(screen.getByRole("button", { name: /remove checkout/i })),
  );
  expect(sent).toEqual({
    id: "component", statusPageId: "page", monitorIds: [], monitorWeights: { m1: 3 }, status: "operational",
  });
});

it("turns off degraded-only visibility together with hiding the component", async () => {
  const sent = await save(() => fireEvent.click(screen.getByRole("checkbox", { name: "Show on the public status page" })));
  expect(sent).toEqual({ id: "component", statusPageId: "page", showcase: false, onlyShowIfDegraded: false });
});

it("says that services could not be read, with Retry", async () => {
  jest.mocked(getSreServices).mockResolvedValueOnce({ success: false, error: "Failed to fetch services", services: [] });
  render(withClient(<ComponentFormDialog open onOpenChange={jest.fn()} statusPageId="page" component={component} monitors={monitors} onSuccess={jest.fn()} />));
  expect(await screen.findByRole("alert")).toHaveTextContent("Services could not be loaded.");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
});
