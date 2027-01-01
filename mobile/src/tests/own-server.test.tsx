import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { useEffect, type ReactNode } from "react";

import { redirectSystemPath } from "@/app/+native-intent";
import SettingsScreen from "@/app/settings";
import SignInScreen from "@/app/sign-in";
import { ToastProvider } from "@/components/toast";
import { createQueryClient } from "@/lib/query-client";
import { endSession, getSession, startSession } from "@/lib/session";
import { openWebPage } from "@/lib/web-page";
import * as WebBrowser from "expo-web-browser";

const mockUseEffect = useEffect;
jest.mock("expo-router", () => ({ useRouter: () => ({}), useFocusEffect: (effect: () => void) => mockUseEffect(effect, [effect]) }));
jest.mock("react-native-safe-area-context", () => jest.requireActual("react-native-safe-area-context/jest/mock").default);
jest.mock("expo-notifications", () => ({ getPermissionsAsync: async () => ({ granted: true }), setNotificationHandler: jest.fn(), IosAuthorizationStatus: { PROVISIONAL: 3 }, AndroidImportance: { HIGH: 4 } }));
jest.mock("@/lib/notification-actions", () => ({ ACKNOWLEDGE: "acknowledge" }));
jest.mock("expo-network", () => ({ addNetworkStateListener: () => ({ remove: jest.fn() }) }));
jest.mock("expo-local-authentication", () => ({ isEnrolledAsync: async () => false, hasHardwareAsync: async () => false, supportedAuthenticationTypesAsync: async () => [] }));
jest.mock("expo-web-browser", () => ({ openBrowserAsync: jest.fn(async () => ({})), openAuthSessionAsync: jest.fn(async () => ({ type: "cancel" })) }));
jest.mock("expo-crypto", () => ({ CryptoDigestAlgorithm: {}, CryptoEncoding: {}, getRandomBytes: (size: number) => new Uint8Array(size), digestStringAsync: async () => "digest" }));

const OWN = "https://sc.example.com";
const own = { cookie: { name: "a", value: "b" }, deviceId: "d", server: OWN };
const fetchMock = globalThis.fetch as unknown as jest.Mock;
const signInPage = WebBrowser.openAuthSessionAsync as jest.Mock;
const show = (children: ReactNode) =>
  render(<QueryClientProvider client={createQueryClient({ queries: { retry: false, gcTime: Infinity }, mutations: { gcTime: 0, networkMode: "always" } })}><ToastProvider>{children}</ToastProvider></QueryClientProvider>);

beforeEach(async () => {
  jest.clearAllMocks();
  fetchMock.mockReset().mockRejectedValue(new TypeError("Network request failed"));
  // The last sign-in was on Cloud.
  startSession({ cookie: own.cookie, deviceId: "c" });
  await endSession();
});

describe("the sign-in screen", () => {
  it("goes straight to Supercheck Cloud, and asks for an address only when someone wants their own server", async () => {
    await show(<SignInScreen />);
    expect(screen.queryByLabelText("Server address")).toBeNull();
    await fireEvent.press(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(signInPage.mock.calls[0][0]).toMatch(/^https:\/\/app\.supercheck\.io\/mobile\/authorize/));
    expect(fetchMock).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByRole("button", { name: "Use your own server" }));
    expect(screen.getByLabelText("Server address")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in" }).props.accessibilityState.disabled).toBe(true);
  });

  it("checks the server before the browser opens", async () => {
    await show(<SignInScreen />);
    await fireEvent.press(screen.getByRole("button", { name: "Use your own server" }));
    await fireEvent.changeText(screen.getByLabelText("Server address"), "sc.example.com");
    await fireEvent.press(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText(/^Can't reach sc\.example\.com/)).toBeTruthy();
    expect(signInPage).not.toHaveBeenCalled();

    fetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => JSON.stringify({ hosting: {}, mobileApp: { enabled: true } }) });
    await fireEvent.press(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(signInPage.mock.calls[0][0]).toMatch(/^https:\/\/sc\.example\.com\/mobile\/authorize/));
  });

  it("opens with the same server after that server ended the session", async () => {
    startSession(own);
    await endSession({ endedByServer: true });
    await show(<SignInScreen />);
    expect(screen.getByText(/^You were signed out/)).toBeTruthy();
    expect(screen.getByLabelText("Server address").props.value).toBe(OWN);
  });
});

describe("Settings on a person's own server", () => {
  it("opens pages of that server", async () => {
    startSession(own);
    await openWebPage("/report/run/r1");
    expect(WebBrowser.openBrowserAsync).toHaveBeenCalledWith(`${OWN}/report/run/r1`);
  });

  it("opens a link of another server in the browser, and never looks it up on this one", () => {
    const page = "/incidents/0190a1b2-0000-7000-8000-000000000001";
    startSession(own);
    expect(redirectSystemPath({ path: `https://app.supercheck.io${page}`, initial: true })).toBe("/");
    expect(redirectSystemPath({ path: `https://app.supercheck.io${page}`, initial: false })).toBeNull();
    expect(WebBrowser.openBrowserAsync).toHaveBeenCalledWith(`https://app.supercheck.io${page}`);
    expect(redirectSystemPath({ path: `${OWN}${page}`, initial: false })).toMatch(/^\/open\/incident\//);
    expect(redirectSystemPath({ path: `supercheck:/${page}`, initial: false })).toMatch(/^\/open\/incident\//);
    expect(WebBrowser.openBrowserAsync).toHaveBeenCalledTimes(2);
  });

  it("does not take a proxy's refusal for a sign-out", async () => {
    startSession(own);
    fetchMock.mockImplementation(async (_url: string, options?: { method?: string }) => ({ ok: false, status: options?.method === "DELETE" ? 403 : 500, text: async () => "<html>Forbidden</html>" }));
    await show(<SettingsScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: /^Sign out/ }));
    await fireEvent.press(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByText("Sign out without the server?")).toBeTruthy();
    expect(getSession()).toEqual(own);
  });

  it("lets a phone leave a server that is gone, and says what that leaves behind", async () => {
    startSession(own);
    await show(<SettingsScreen />);
    // Nothing of the account could be loaded.
    expect(await screen.findByText("This could not be loaded")).toBeTruthy();
    expect(screen.getByText("sc.example.com. Sign out to use another one")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: /^Sign out/ }));
    await fireEvent.press(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByText("Sign out without the server?")).toBeTruthy();
    expect(screen.getByText(/it may keep sending alerts here/)).toBeTruthy();
    expect(getSession()).toEqual(own);
    await act(async () => fireEvent.press(screen.getByRole("button", { name: "Sign out anyway" })));
    expect(getSession()).toBeNull();
  });

  it("keeps a phone signed in to Supercheck Cloud when the sign-out does not arrive", async () => {
    startSession({ cookie: own.cookie, deviceId: "c" });
    await show(<SettingsScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: /^Sign out/ }));
    await fireEvent.press(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByText(/^We could not confirm that this went through/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign out anyway" })).toBeNull();
    expect(getSession()).not.toBeNull();
  });
});
