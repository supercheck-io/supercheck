import { act, render, waitFor } from "@testing-library/react";
import { ChatwootWidget, resetChatwootSession } from "./chatwoot-widget";
import { SupportChat } from "./support-chat";

let mockUserId: string | null = "u1";

let mockSegments: string[] = [];
const mockUseSession = jest.fn();
jest.mock("next/navigation", () => ({ usePathname: () => "/dashboard", useSelectedLayoutSegments: () => mockSegments }));
jest.mock("@/utils/auth-client", () => ({
  useSession: () => (mockUseSession(), {
    data: mockUserId
      ? { user: { id: mockUserId, email: `${mockUserId}@example.com` }, session: {} }
      : null,
  }),
}));
const mockImpersonation = jest.fn();
let mockIdle = true;
jest.mock("@/hooks/use-impersonation-status", () => ({
  useImpersonationStatus: (opts: unknown) => mockImpersonation(opts),
}));
jest.mock("@/hooks/use-idle", () => ({ useIdle: () => mockIdle }));
jest.mock("./chatwoot-widget", () => ({
  ChatwootWidget: jest.fn(() => null),
  resetChatwootSession: jest.fn(),
}));

const originalFetch = global.fetch;
const fetchMock = jest.fn();
const widgetMock = jest.mocked(ChatwootWidget);
const response = (body: unknown) => ({ ok: true, json: async () => body }) as Response;

describe("SupportChat identity requests", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    fetchMock.mockReset();
    mockUserId = "u1";
    mockIdle = true;
    mockSegments = ["(main)"];
    mockImpersonation.mockReturnValue({ isImpersonating: false, isKnown: true });
    global.fetch = fetchMock;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it.each([null, "u2"])("ignores the old user's late token after changing session to %p", async (nextUserId) => {
    let resolveOldToken!: (value: Response) => void;
    const oldToken = new Promise<Response>((resolve) => { resolveOldToken = resolve; });
    fetchMock
      .mockResolvedValueOnce(response({ enabled: true, baseUrl: "https://app.chatwoot.com", websiteToken: "test" }))
      .mockReturnValueOnce(oldToken)
      .mockResolvedValueOnce(response({ token: "new-user-hash" }));

    const { rerender } = render(<SupportChat />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(widgetMock).not.toHaveBeenCalled();

    mockUserId = nextUserId;
    rerender(<SupportChat />);
    expect(resetChatwootSession).toHaveBeenCalledTimes(1);
    if (nextUserId) {
      await waitFor(() => expect(widgetMock).toHaveBeenCalled());
    }

    const callsBeforeOldResponse = widgetMock.mock.calls.length;
    await act(async () => {
      resolveOldToken(response({ token: "old-user-hash" }));
      await oldToken;
    });
    expect(widgetMock).toHaveBeenCalledTimes(callsBeforeOldResponse);
    if (nextUserId) {
      const props = widgetMock.mock.calls.at(-1)?.[0];
      expect(props?.user).toMatchObject({ id: "u2", identityValidationToken: "new-user-hash" });
    } else {
      expect(widgetMock).not.toHaveBeenCalled();
    }
  });

  it("still clears the old user's chat after a public status page sits between the two users", () => {
    fetchMock.mockResolvedValue(response({ enabled: false, baseUrl: null, websiteToken: null }));
    const { rerender } = render(<SupportChat />);
    mockSegments = ["(public)"];
    rerender(<SupportChat />);
    mockUserId = "u2";
    mockSegments = ["(main)"];
    rerender(<SupportChat />);
    expect(resetChatwootSession).toHaveBeenCalledTimes(1);
  });

  it("asks for no session or config on a public status page, whatever host serves it", () => {
    mockSegments = ["(public)", "status", "abc"];
    render(<SupportChat />);
    expect(mockUseSession).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reads its config only once the browser is idle", async () => {
    mockIdle = false;
    fetchMock.mockResolvedValue(response({ enabled: false, baseUrl: null, websiteToken: null }));
    const { rerender } = render(<SupportChat />);
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchMock).not.toHaveBeenCalled();
    mockIdle = true;
    rerender(<SupportChat />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/config/chatwoot"));
  });

  it("asks for impersonation status only when chat is enabled", async () => {
    fetchMock.mockResolvedValue(response({ enabled: false, baseUrl: null, websiteToken: null }));
    render(<SupportChat />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(mockImpersonation).toHaveBeenLastCalledWith({ enabled: false });
  });

  it.each([
    ["while the impersonation status is unknown", { isImpersonating: false, isKnown: false }],
    ["while an admin impersonates", { isImpersonating: true, isKnown: true }],
  ])("stays hidden %s", async (_label, status) => {
    mockImpersonation.mockReturnValue(status);
    fetchMock
      .mockResolvedValueOnce(response({ enabled: true, baseUrl: "https://app.chatwoot.com", websiteToken: "test" }))
      .mockResolvedValueOnce(response({ token: "hash" }));
    render(<SupportChat />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 10));
    expect(mockImpersonation).toHaveBeenLastCalledWith({ enabled: true });
    expect(widgetMock).not.toHaveBeenCalled();
  });
});
