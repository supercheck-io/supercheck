import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useDiscardDialog } from "@/components/on-call/use-discard-dialog";
import { ConnectorFormDialog } from "@/components/sre/connectors/connector-form-dialog";
import { ServiceFormDialog } from "@/components/sre/services/service-form-dialog";
import { ComponentFormDialog } from "@/components/status-pages/component-form-dialog";
import { IncidentFormDialog } from "@/components/status-pages/incident-form-dialog";
import { IncidentUpdateDialog } from "@/components/status-pages/incident-update-dialog";

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ projectId: "p1" }) }));
jest.mock("@/hooks/use-sre", () => ({ useSreIncidentAssignees: () => ({ data: undefined }) }));
jest.mock("@/hooks/use-status-pages", () => ({ useStatusPages: () => ({ statusPages: [] }), useStatusPageDetail: () => ({ components: [] }) }));
jest.mock("@/actions/sre-services", () => ({ createSreService: jest.fn(), updateSreService: jest.fn(), getSreServices: async () => ({ success: true, services: [] }) }));
jest.mock("@/actions/sre-connectors", () => ({ createSreConnector: jest.fn() }));
jest.mock("@/actions/sre-incidents", () => ({ getSreIncidents: async () => ({ success: true, incidents: [] }) }));
jest.mock("@/actions/create-incident", () => ({ createIncident: jest.fn() }));
jest.mock("@/actions/create-component", () => ({ createComponent: jest.fn() }));
jest.mock("@/actions/update-component", () => ({ updateComponent: jest.fn() }));
jest.mock("@/actions/update-incident-status", () => ({ updateIncidentStatus: jest.fn() }));

const incident = { id: "i1", name: "API down", status: "investigating", affectedComponentsCount: 1 };
const forms: [string, RegExp, (onOpenChange: (open: boolean) => void) => ReactElement][] = [
  ["integration", /^Title/, (close) => <ConnectorFormDialog open onOpenChange={close} setupOptions={{ services: [], privateAgents: [] } as never} onSaved={jest.fn()} />],
  ["service", /^Title/, (close) => <ServiceFormDialog open onOpenChange={close} service={null} onSaved={jest.fn()} />],
  ["component", /^Title/, (close) => <ComponentFormDialog open onOpenChange={close} statusPageId="s1" monitors={[]} onSuccess={jest.fn()} />],
  ["status update", /^Title/, (close) => <IncidentFormDialog open onOpenChange={close} statusPageId="s1" components={[]} onSuccess={jest.fn()} />],
  ["posted update", /^Update Message/, (close) => <IncidentUpdateDialog open onOpenChange={close} statusPageId="s1" incident={incident as never} onSuccess={jest.fn()} />],
];

it.each(forms)("asks before Escape drops a typed %s, and only then", async (_name, label, form) => {
  const onOpenChange = jest.fn();
  render(<QueryClientProvider client={new QueryClient()}>{form(onOpenChange)}</QueryClientProvider>);
  await act(async () => {});
  const field = screen.getByLabelText(label);

  fireEvent.keyDown(field, { key: "Escape" });
  expect(onOpenChange).toHaveBeenCalledWith(false);
  onOpenChange.mockClear();

  await act(async () => { fireEvent.change(field, { target: { value: "typed" } }); });
  fireEvent.keyDown(field, { key: "Escape" });
  expect(onOpenChange).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

it.each(forms)("closes a typed %s from Cancel without asking", async (_name, label, form) => {
  const onOpenChange = jest.fn();
  render(<QueryClientProvider client={new QueryClient()}>{form(onOpenChange)}</QueryClientProvider>);
  await act(async () => { fireEvent.change(screen.getByLabelText(label), { target: { value: "typed" } }); });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

it("does not ask on the next form when a save closed this one while the question was open", () => {
  const Form = ({ changed }: { changed: boolean }) => {
    const discard = useDiscardDialog(changed, "This form", jest.fn());
    return <><button onClick={discard.close}>close</button>{changed && discard.dialog}</>;
  };
  const view = render(<Form changed />);
  fireEvent.click(screen.getByText("close"));
  expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  view.rerender(<Form changed={false} />);
  view.rerender(<Form changed />);
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
});
