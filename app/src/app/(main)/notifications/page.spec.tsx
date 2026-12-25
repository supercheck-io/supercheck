import { fireEvent, render, screen } from "@testing-library/react";
import NotificationsPage from "./page";

const useProvidersMock = jest.fn();
jest.mock("@/hooks/use-alerts", () => ({
  useNotificationProviders: () => useProvidersMock(),
  useNotificationProviderMutations: () => ({
    createProvider: { mutateAsync: jest.fn() },
    updateProvider: { mutateAsync: jest.fn() },
    deleteProvider: { mutateAsync: jest.fn() },
  }),
}));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ currentProject: null }) }));
const mockReplace = jest.fn();
let mockParams = new URLSearchParams();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: mockReplace }),
  useSearchParams: () => mockParams,
}));
jest.mock("@/components/alerts/delivery-history", () => ({ DeliveryHistory: () => <div>delivery-history</div> }));
const mockPhones = jest.fn(() => [] as { name: string }[]);
jest.mock("@/components/alerts/phones", () => ({
  usePhones: () => mockPhones(),
  Phones: ({ phones }: { phones: { name: string }[] }) => <div>{phones[0].name}</div>,
}));
jest.mock("@/components/page-breadcrumbs", () => ({ PageBreadcrumbs: () => null }));
const mockFormProps = jest.fn();
jest.mock("@/components/alerts/notification-provider-form", () => ({
  NotificationProviderForm: (props: unknown) => {
    mockFormProps(props);
    return null;
  },
}));
jest.mock("@/components/alerts/notification-channels-component", () => ({
  NotificationChannelsComponent: ({ onEditChannel, onDeleteChannel, providersData }: { onEditChannel: (c: unknown) => void; onDeleteChannel: (c: unknown) => void; providersData: unknown[] }) => (
    <>
      <button type="button" onClick={() => onEditChannel(providersData[0])}>edit-first</button>
      <button type="button" onClick={() => onDeleteChannel(providersData[0])}>delete-first</button>
    </>
  ),
}));

it("shows an error with Retry instead of 'No notification channels' when the load fails", () => {
  const refetch = jest.fn();
  useProvidersMock.mockReturnValue({ providers: [], isLoading: false, error: new Error("boom"), refetch });
  render(<NotificationsPage />);
  expect(screen.getByRole("alert")).toHaveTextContent("boom");
  expect(screen.queryByText("No notification channels")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(refetch).toHaveBeenCalled();
});

it("opens Delivery history from ?tab=history and switches tabs through the URL", () => {
  mockParams = new URLSearchParams("tab=history");
  useProvidersMock.mockReturnValue({ providers: [], isLoading: false, error: null, refetch: jest.fn() });
  render(<NotificationsPage />);
  expect(screen.getByText("delivery-history")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Create channel/ })).toBeNull();
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Channels" }));
  expect(mockReplace).toHaveBeenCalledWith("/notifications", { scroll: false });
  mockParams = new URLSearchParams();
});

it("edits with the fetched provider, so hidden secrets keep their maskedFields", () => {
  const provider = {
    id: "p1", name: "JSM", type: "webhook", isEnabled: true, createdAt: "2026-11-18T00:00:00Z",
    config: { name: "JSM", preset: "jsm_ops" }, maskedFields: ["url", "headers"],
  };
  useProvidersMock.mockReturnValue({ providers: [provider], isLoading: false, error: null, refetch: jest.fn() });
  render(<NotificationsPage />);
  fireEvent.click(screen.getByRole("button", { name: "edit-first" }));
  const edit = mockFormProps.mock.calls.map(([props]) => props as { initialData?: { maskedFields?: string[] } }).find((props) => props.initialData);
  expect(edit?.initialData?.maskedFields).toEqual(["url", "headers"]);
});

it("shows My phones only to someone who signed in to the mobile app", () => {
  useProvidersMock.mockReturnValue({ providers: [], isLoading: false, error: null, refetch: jest.fn() });
  mockParams = new URLSearchParams("tab=phones");
  const { rerender } = render(<NotificationsPage />);
  expect(screen.queryByRole("tab", { name: "My phones" })).toBeNull();
  expect(screen.getByText("No notification channels")).toBeInTheDocument();
  mockPhones.mockReturnValue([{ name: "Pixel 11" }]);
  rerender(<NotificationsPage />);
  expect(screen.getByRole("tab", { name: "My phones", selected: true })).toBeInTheDocument();
  expect(screen.getByText("Pixel 11")).toBeInTheDocument();
  mockParams = new URLSearchParams();
});

it("names the channel by its current name in the delete dialog", () => {
  const provider = { id: "p1", name: "Renamed by API", type: "email", isEnabled: true, createdAt: "2026-11-18T00:00:00Z", config: { name: "Old name" } };
  useProvidersMock.mockReturnValue({ providers: [provider], isLoading: false, error: null, refetch: jest.fn() });
  render(<NotificationsPage />);
  fireEvent.click(screen.getByRole("button", { name: "delete-first" }));
  expect(screen.getByRole("alertdialog")).toHaveTextContent("Renamed by API");
  expect(screen.getByRole("alertdialog")).not.toHaveTextContent("Old name");
});
