import { act, render, waitFor } from "@testing-library/react-native";

import RootLayout from "@/app/_layout";
import { queryClient } from "@/lib/query-client";

const mockRouter = { push: jest.fn(), dismissTo: jest.fn() };
let mockTap: (response: unknown) => void;
jest.mock("expo-router", () => {
  const Stack = Object.assign(() => null, { Screen: () => null, Protected: () => null });
  return { useRouter: () => mockRouter, Stack, ThemeProvider: ({ children }: { children: unknown }) => children, DarkTheme: { colors: {} }, DefaultTheme: { colors: {} } };
});
jest.mock("expo-notifications", () => ({
  getLastNotificationResponse: () => null,
  clearLastNotificationResponse: jest.fn(),
  setNotificationHandler: jest.fn(),
  setNotificationCategoryAsync: jest.fn(),
  addNotificationReceivedListener: () => ({ remove: jest.fn() }),
  addNotificationResponseReceivedListener: (listener: typeof mockTap) => { mockTap = listener; return { remove: jest.fn() }; },
  DEFAULT_ACTION_IDENTIFIER: "tap",
}));
jest.mock("react-native-safe-area-context", () => jest.requireActual("react-native-safe-area-context/jest/mock").default);
jest.mock("expo-network", () => ({ addNetworkStateListener: () => ({ remove: jest.fn() }) }));
jest.mock("expo-status-bar", () => ({ StatusBar: () => null }));
jest.mock("@/lib/fonts", () => ({ usePreviewFonts: () => true }));
jest.mock("@/lib/notifications", () => ({ registerDevice: async () => undefined, onNewPushToken: () => ({ remove: jest.fn() }) }));
jest.mock("@/lib/session", () => ({ useSession: () => ({ session: { deviceId: "d1" } }), lastServer: () => "https://app.supercheck.io", getSession: () => null, getPreferences: () => ({ projectId: mockProject }), setPreferences: jest.fn() }));

const INCIDENT = "11111111-1111-4111-8111-111111111111";
const mockProject = "22222222-2222-4222-8222-222222222222";
const tap = (id: string, data: unknown, actionIdentifier = "tap") => act(() => mockTap({ actionIdentifier, notification: { date: 1, request: { identifier: id, content: { data } } } }));

it("opens the waiting list for a notification about several incidents, and the incident for one about a single one", async () => {
  await render(<RootLayout />);
  await waitFor(() => expect(mockTap).toBeDefined());
  await tap("a", { kind: "on_call" });
  expect(mockRouter.dismissTo).toHaveBeenLastCalledWith("/on-call");
  queryClient.setQueryData(["me"], { projects: [{ id: mockProject }] });
  await tap("b", { kind: "incident", projectId: mockProject, targetId: INCIDENT });
  expect(mockRouter.push).toHaveBeenLastCalledWith({ pathname: "/incident/[id]", params: { id: INCIDENT } });
  // The "Open incident" button opens it too; "Still on it" answers without opening.
  const calls = mockRouter.push.mock.calls.length;
  await tap("c", { kind: "incident", projectId: mockProject, targetId: INCIDENT }, "open");
  expect(mockRouter.push).toHaveBeenCalledTimes(calls + 1);
  await tap("d", { kind: "incident", projectId: mockProject, targetId: INCIDENT }, "acknowledge");
  expect(mockRouter.push).toHaveBeenCalledTimes(calls + 1);
});
