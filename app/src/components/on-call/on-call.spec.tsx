import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { PagingOffNotice } from "@/components/on-call/paging-off-notice";
import { ConfirmDelete } from "./confirm-delete";
import { CoverDialog, localInputValue } from "./cover-dialog";
import { dayPart, inMinutes, logTime, shiftRange, shiftStart, timeLeft } from "./format";
import { IncidentPagingCard, pagingText } from "./incident-paging-card";
import { OnCallTest } from "./on-call-setup";
import { OnCallTabs } from "./on-call-tabs";
import { methodText, PageLogPanel, PageStatus } from "./page-log-panel";
import { PoliciesPanel } from "./policies-panel";
import { PolicyForm } from "./policy-form";
import { PolicySteps } from "./policy-steps";
import { ScheduleCalendar } from "./schedule-calendar";
import { ScheduleDetail } from "./schedule-detail";
import { ScheduleForm } from "./schedule-form";
import { ShiftStrip } from "./shift-strip";
import { SchedulesPanel } from "./schedules-panel";
import type { CalendarShift, Page, Paging, Policy, Schedule } from "@/hooks/use-on-call";
import { AVATAR_PRESETS } from "@/lib/avatar-presets";
import { PICTURES_HEADER } from "@/lib/project-header";
import type { NotPaged } from "@/lib/on-call/who-is-paged";

let mockPathname = "/on-call";
let mockSearch = "";
let mockUserRole = "org_admin";
const mockReplace = jest.fn();
// One router for every render, like the real one.
const mockRouter = { push: jest.fn(), replace: (...args: unknown[]) => mockReplace(...args) };
const mockAcknowledge = jest.fn(async (_input: { incidentId: string }) => ({ success: true, message: "Incident acknowledged" }));
jest.mock("@/actions/sre-incident-lifecycle", () => ({ acknowledgeSreIncident: (input: { incidentId: string }) => mockAcknowledge(input) }));
jest.mock("@/utils/auth-client", () => ({ useSession: () => ({ data: { user: { id: "me" } } }) }));
jest.mock("@/hooks/use-project-context", () => ({
  useProjectContext: () => ({ projectId: "p-1", currentProject: mockUserRole ? { userRole: mockUserRole } : null }),
  useOpenedProjectId: () => "p-1",
}));
let mockAppEnabled = true;
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ isMobileAppEnabled: mockAppEnabled }) }));
jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
jest.mock("next/navigation", () => ({
  useRouter: () => mockRouter,
  usePathname: () => mockPathname,
  useSearchParams: () => new URLSearchParams(mockSearch),
}));
jest.mock("@/actions/sre-services", () => ({ getSreServices: async () => ({ success: true, services: [{ id: "s-1", name: "Checkout", status: "active" }] }) }));
jest.mock("@/hooks/use-alerts", () => ({ useNotificationProviders: () => ({ providers: [{ id: "c-1", name: "Ops chat", type: "slack", config: {}, isEnabled: true }, { id: "c-2", name: "PagerDuty", type: "webhook", config: { preset: "pagerduty" }, isEnabled: true }] }) }));
const mockToast = { success: jest.fn(), error: jest.fn() };
jest.mock("sonner", () => ({ toast: { success: (...a: unknown[]) => mockToast.success(...a), error: (...a: unknown[]) => mockToast.error(...a) } }));

const me = { id: "me", name: "Maya" };
const sam = { id: "sam", name: "Sam" };
const schedule: Schedule = {
  id: "sch-1", name: "Primary", timezone: "Europe/Berlin", rotation: "weekly", handoffTime: "09:00", handoffWeekday: 1, members: [me, sam], covers: [], unavailable: [], noPhone: [], quietPhone: [], usedBy: [{ id: "p-1", name: "Checkout", skipped: [] }], usedByOthers: false, canCover: true,
  onCallNow: { person: me, startsAt: "2099-01-05T08:00:00.000Z", endsAt: "2099-01-12T08:00:00.000Z", cover: false, coverId: null },
  next: { person: sam, startsAt: "2099-01-12T08:00:00.000Z", endsAt: "2099-01-19T08:00:00.000Z", cover: false, coverId: null },
};
const policy: Policy = {
  id: "pol-1", name: "Production", repeatCount: 1, askAgainMinutes: null, callUnanswered: false, wholeProject: true, services: [],
  steps: [{ targetType: "schedule", targetId: "sch-1", waitMinutes: 5, targetName: "Primary" }, { targetType: "user", targetId: "sam", waitMinutes: 10, targetName: "Sam" }],
};
const page = (over: Partial<Page> = {}): Page => ({ id: "d-1", kind: "page", method: "email", status: "sent", at: "2026-01-01T09:00:00.000Z", sentAt: "2026-01-01T09:00:01.000Z", step: 1, person: sam, channel: null, incident: null, ...over });

let replies: Record<string, unknown>;
let calendar: CalendarShift[] | null = [];
/** The server sends pictures only to a request that asks for them. */
const asServed = (body: unknown, init?: RequestInit) => (new Headers(init?.headers).has(PICTURES_HEADER) ? body : JSON.parse(JSON.stringify(body, (key, value) => (key === "image" ? undefined : value))));
const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
  if (url.includes("/calendar?")) return { ok: Boolean(calendar), status: calendar ? 200 : 500, json: async () => asServed({ shifts: calendar }, init) };
  const body = replies[`${init?.method ?? "GET"} ${url}`] ?? replies[url] ?? { success: true };
  const failed = Boolean((body as { error?: string }).error);
  return { ok: !failed, status: failed ? 409 : 200, json: async () => asServed(body, init) };
});
const sent = (method: string) => fetchMock.mock.calls.filter(([, init]) => init?.method === method).map(([url, init]) => ({ url, body: init?.body ? JSON.parse(init.body as string) : undefined }));

beforeAll(() => {
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Element.prototype.scrollIntoView = jest.fn();
  Element.prototype.hasPointerCapture = jest.fn();
});
beforeEach(() => {
  jest.clearAllMocks();
  mockPathname = "/on-call";
  mockSearch = "";
  mockUserRole = "org_admin";
  mockAppEnabled = true;
  calendar = [];
  global.fetch = fetchMock as never;
  replies = {
    "/api/on-call/schedules": { schedules: [schedule] },
    "/api/on-call/people": { people: [{ ...me, inProject: true }, { ...sam, inProject: true }] },
    "/api/on-call/policies": { policies: [policy], severities: ["sev1", "sev2"], defaultSeverities: ["sev1", "sev2"], usesDefault: false },
  };
});
/** The number under a label in the page log summary. */
const metric = (label: string) => screen.getByText(label, { selector: "dt" }).nextElementSibling;
const show = (ui: React.ReactNode) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);
const pick = async (label: string, option: string) => {
  fireEvent.keyDown(screen.getByRole("combobox", { name: label }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("option", { name: option }));
};

describe("schedules", () => {
  it("points to the policy step while nobody can be paged, only for people who can set it up", async () => {
    replies["/api/on-call/policies"] = { policies: [], severities: ["sev1"], defaultSeverities: ["sev1", "sev2"], usesDefault: false };
    const { unmount } = show(<SchedulesPanel paging canConfigure canManage header={(action) => <div>{action}</div>} />);
    expect(await screen.findByRole("link", { name: "Set up a policy" })).toHaveAttribute("href", "/on-call?tab=policies");
    unmount();
    show(<SchedulesPanel paging canConfigure={false} canManage={false} header={(action) => <div>{action}</div>} />);
    await screen.findByText("Primary");
    expect(screen.queryByRole("link", { name: "Set up a policy" })).not.toBeInTheDocument();
  });

  it("marks a schedule with someone who lost access, and says who on its page", async () => {
    const changed = { ...schedule, unavailable: [sam] };
    replies["/api/on-call/schedules"] = { schedules: [changed] };
    replies["/api/on-call/schedules/sch-1"] = { schedule: { ...changed, shifts: [] } };
    show(<SchedulesPanel paging canConfigure canManage header={(action) => <div>{action}</div>} />);
    expect(await screen.findByText("Needs a change")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Set up a policy" })).not.toBeInTheDocument();
    show(<ScheduleDetail id="sch-1" canManage />);
    expect(await screen.findByText(/Sam can no longer work on incidents in any project/)).toHaveTextContent("Someone else is paged in their turn. Edit the schedule to replace them.");
  });

  it("does not promise that someone else is paged when nobody is left", async () => {
    replies["/api/on-call/schedules/sch-1"] = { schedule: { ...schedule, members: [sam], unavailable: [sam], shifts: [] } };
    show(<ScheduleDetail id="sch-1" canManage />);
    expect(await screen.findByText(/Sam can no longer work on incidents/)).toHaveTextContent("Nobody is left in this rotation, so pages skip it unless someone covers. Edit the schedule to replace them.");
  });

  it("warns about phones silent mode can mute, and about people who can only be paged by email", async () => {
    const flagged = { ...schedule, quietPhone: [sam], noPhone: [me] };
    replies["/api/on-call/schedules/sch-1"] = { schedule: { ...flagged, shifts: [] } };
    show(<ScheduleDetail id="sch-1" canManage={false} />);
    expect(await screen.findByText(/Silent mode can mute pages on the phone of Sam\./)).toBeInTheDocument();
    expect(screen.getByText(/You can only be paged by email\./)).toBeInTheDocument();
  });

  it.each([[true, "is not in the app stores yet"], [false, "is not turned on for this server"]])("never sends people to an app they cannot get (phone app on: %s)", async (appEnabled, reason) => {
    mockAppEnabled = appEnabled;
    replies["/api/on-call/schedules/sch-1"] = { schedule: { ...schedule, noPhone: [me], shifts: [] } };
    show(<ScheduleDetail id="sch-1" canManage={false} />);
    const warning = await screen.findByText(/You can only be paged by email\./);
    expect(warning).toHaveTextContent(reason);
    expect(warning).not.toHaveTextContent(/sign in/i);
  });

  it("says which projects use a schedule, and who one of them skips", async () => {
    const shared = { ...schedule, usedBy: [{ id: "p-1", name: "Checkout", skipped: [] }, { id: "p-2", name: "Website", skipped: [sam] }], usedByOthers: true };
    replies["/api/on-call/schedules"] = { schedules: [shared, { ...schedule, id: "sch-2", name: "Spare", usedBy: [] }] };
    replies["/api/on-call/schedules/sch-1"] = { schedule: { ...shared, canCover: false, shifts: [] } };
    const { unmount } = show(<SchedulesPanel paging canConfigure canManage={false} header={(action) => <div>{action}</div>} />);
    expect(await screen.findByText("Checkout, Website, other projects")).toBeInTheDocument();
    expect(screen.getByText("Not used")).toBeInTheDocument();
    expect(screen.getByText(/Shared by all projects/)).toHaveTextContent("Owners and admins can change them.");
    expect(screen.queryByRole("button", { name: "New schedule" })).toBeNull();
    unmount();
    show(<ScheduleDetail id="sch-1" canManage={false} />);
    expect(await screen.findByText(/Sam cannot work on incidents in Website/)).toBeInTheDocument();
    for (const name of ["Add cover", "Edit", "Delete"]) expect(screen.queryByRole("button", { name })).toBeNull();
  });

  it("lists a shift that starts on the last of the 30 days", async () => {
    const at = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
    replies["/api/on-call/schedules/sch-1"] = { schedule: { ...schedule, onCallNow: null, shifts: [{ person: sam, startsAt: at(29.5), endsAt: at(31), cover: true }] } };
    show(<ScheduleDetail id="sch-1" canManage={false} />);
    expect(within(await screen.findByRole("list", { name: "Next shifts" })).getByText("Sam")).toBeInTheDocument();
  });

  it("says nobody in the rotation can work on a project's incidents when every member is skipped", async () => {
    const blocked = { ...schedule, usedBy: [{ id: "p-2", name: "Website", skipped: [me, sam] }] };
    replies["/api/on-call/schedules/sch-1"] = { schedule: { ...blocked, shifts: [] } };
    show(<ScheduleDetail id="sch-1" canManage={false} />);
    expect(await screen.findByText(/Nobody in this rotation can work on incidents in Website\./)).toBeInTheDocument();
  });

  it("asks before it drops unsaved changes, and only then", async () => {
    const onClose = jest.fn();
    show(<ScheduleForm schedule={schedule} onClose={onClose} />);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Main" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Keep editing" }));
    expect(screen.getByLabelText("Name")).toHaveValue("Main");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes at once when nothing changed", () => {
    const onClose = jest.fn();
    show(<ScheduleForm schedule={schedule} onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("names who is on call, with You for the viewer, and hides creation without the permission", async () => {
    show(<SchedulesPanel paging canConfigure={false} canManage={false} header={(action) => <div>{action}</div>} />);
    expect(await screen.findByText("Primary")).toBeInTheDocument();
    expect(screen.getByText("You")).toBeInTheDocument();
    expect(screen.getByText("Sam")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New schedule" })).toBeNull();
  });

  it("shows the error with a retry instead of an empty list", async () => {
    replies["/api/on-call/schedules"] = { error: "Nope" };
    show(<SchedulesPanel paging canConfigure canManage header={(action) => <div>{action}</div>} />);
    expect(await screen.findByText("Schedules could not be loaded")).toBeInTheDocument();
    expect(screen.queryByText("No on-call schedule yet")).toBeNull();
  });

  it("offers a first schedule on its own tab also when the policies cannot be read", async () => {
    replies["/api/on-call/schedules"] = { schedules: [] };
    replies["/api/on-call/policies"] = { error: "Down" };
    mockSearch = "tab=schedules";
    show(<SchedulesPanel paging canConfigure canManage header={(action) => <div>{action}</div>} />);
    expect(await screen.findByRole("button", { name: "New schedule" })).toBeInTheDocument();
  });

  it("offers a first schedule only once it is known that the introduction does not take its place", async () => {
    replies["/api/on-call/schedules"] = { schedules: [] };
    let answer = () => {};
    const waiting = new Promise<void>((resolve) => { answer = resolve; });
    const reply = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => { if (url === "/api/on-call/policies") await waiting; return reply(url, init); });
    try {
      const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(<QueryClientProvider client={queries}><SchedulesPanel paging canConfigure canManage header={(action) => <div>{action}</div>} /></QueryClientProvider>);
      expect(await screen.findByText("No on-call schedule yet")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "New schedule" })).toBeNull();
      // A failed read is tried again, and can still bring the introduction.
      replies["/api/on-call/policies"] = { error: "Down" };
      answer();
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      expect(screen.queryByRole("button", { name: "New schedule" })).toBeNull();
      replies["/api/on-call/policies"] = { policies: [], severities: ["sev1"], defaultSeverities: ["sev1"], usesDefault: false };
      await act(() => queries.invalidateQueries());
      expect(await screen.findByRole("button", { name: "New schedule" })).toBeInTheDocument();
    } finally { fetchMock.mockImplementation(reply); }
  });

  it("an edit sends only what changed, so the current shift does not move", async () => {
    const onClose = jest.fn();
    replies["PATCH /api/on-call/schedules/sch-1"] = { schedule };
    show(<ScheduleForm schedule={schedule} onClose={onClose} />);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Main" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(sent("PATCH")).toEqual([{ url: "/api/on-call/schedules/sch-1", body: { name: "Main" } }]);
  });

  it("an edit does not undo what someone else changed while the form was open", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const form = (current: Schedule) => <QueryClientProvider client={client}><ScheduleForm schedule={current} onClose={jest.fn()} /></QueryClientProvider>;
    const { rerender } = render(form(schedule));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Main" } });
    rerender(form({ ...schedule, handoffTime: "10:00", members: [sam, me] }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(sent("PATCH")).toEqual([{ url: "/api/on-call/schedules/sch-1", body: { name: "Main" } }]));
  });

  it("sends people in the order shown", async () => {
    replies["PATCH /api/on-call/schedules/sch-1"] = { schedule };
    show(<ScheduleForm schedule={schedule} onClose={jest.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Move Sam up" }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(sent("PATCH")[0]?.body).toEqual({ memberIds: ["sam", "me"] }));
  });

  it("says everyone who can be on call is on the list when nobody is left out", async () => {
    show(<ScheduleForm schedule={schedule} onClose={jest.fn()} />);
    expect(await screen.findByText("Everyone who can be on call is on the list")).toBeInTheDocument();
    expect(screen.queryByText(/can't be on call/)).toBeNull();
    expect(screen.queryByText(/hasn't accepted the invitation/)).toBeNull();
  });

  it("says how many viewers cannot be on call, with a link to Members for someone who can change roles", async () => {
    replies["/api/on-call/people"] = { people: [{ ...me, inProject: true }], viewersNotOnCall: 1 };
    const { unmount } = show(<ScheduleForm onClose={jest.fn()} />);
    expect(await screen.findByText(/1 viewer can't be on call\./)).toHaveTextContent("1 viewer can't be on call. Change their role under Members.");
    expect(screen.getByRole("link", { name: "Members" })).toHaveAttribute("href", "/org-admin?tab=members");
    unmount();

    replies["/api/on-call/people"] = { people: [{ ...me, inProject: true }], viewersNotOnCall: 2 };
    show(<ScheduleForm onClose={jest.fn()} />);
    expect(await screen.findByText(/2 viewers can't be on call\./)).toHaveTextContent("2 viewers can't be on call. Change their role under Members.");
  });

  it("says how many people have not accepted their invitation yet", async () => {
    replies["/api/on-call/people"] = { people: [{ ...me, inProject: true }], pendingInvitations: 1 };
    const { unmount } = show(<ScheduleForm onClose={jest.fn()} />);
    expect(await screen.findByText(/1 person hasn't accepted the invitation yet\./)).toHaveTextContent(
      "1 person hasn't accepted the invitation yet. You can add them once they join.",
    );
    unmount();

    replies["/api/on-call/people"] = { people: [{ ...me, inProject: true }], pendingInvitations: 2 };
    show(<ScheduleForm onClose={jest.fn()} />);
    expect(await screen.findByText(/2 people haven't accepted the invitation yet\./)).toHaveTextContent(
      "2 people haven't accepted the invitation yet. You can add them once they join.",
    );
  });

  it("does not link to Members for someone who may not change roles", async () => {
    mockUserRole = "project_editor";
    replies["/api/on-call/people"] = { people: [{ ...me, inProject: true }], viewersNotOnCall: 1 };
    show(<ScheduleForm onClose={jest.fn()} />);
    expect(await screen.findByText(/1 viewer can't be on call\./)).toHaveTextContent(/^1 viewer can't be on call\.$/);
    expect(screen.queryByRole("link", { name: "Members" })).toBeNull();
  });
});

it("dates both ends of a shift: a weekly one starts and ends on the same weekday", () => {
  expect(shiftRange({ startsAt: "2026-01-05T12:00:00Z", endsAt: "2026-01-12T12:00:00Z" })).toMatch(/\b5\b.* to .*\b12\b/);
});

describe("cover", () => {
  it("asks before removing a cover from the list, keeps it without a request, and deletes on confirm", async () => {
    const cover = { id: "cov-1", person: sam, startsAt: "2099-01-12T08:00:00.000Z", endsAt: "2099-01-13T08:00:00.000Z" };
    replies["/api/on-call/schedules/sch-1"] = { schedule: { ...schedule, covers: [cover], shifts: [] } };
    show(<ScheduleDetail id="sch-1" canManage />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove cover by Sam" }));
    let dialog = await screen.findByRole("alertdialog");
    const callsBefore = fetchMock.mock.calls.length;
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep it" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(sent("DELETE")).toEqual([]);
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
    fireEvent.click(screen.getByRole("button", { name: "Remove cover by Sam" }));
    dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove cover" }));
    await waitFor(() => expect(sent("DELETE")).toEqual([{ url: "/api/on-call/schedules/sch-1/covers/cov-1", body: undefined }]));
  });

  it("reads the times in the schedule's zone, not the browser's", async () => {
    show(<CoverDialog schedule={schedule} onClose={jest.fn()} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await pick("Who covers", "Sam");
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2099-07-01T09:00" } });
    fireEvent.change(screen.getByLabelText("Until"), { target: { value: "2099-07-02T09:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Add cover" }));
    await waitFor(() => expect(sent("POST")).toEqual([{ url: "/api/on-call/schedules/sch-1/covers", body: { userId: "sam", startsAt: "2099-07-01T07:00:00.000Z", endsAt: "2099-07-02T07:00:00.000Z" } }]));
  });

  it("refuses a time the clocks skip, instead of saving another one", async () => {
    show(<CoverDialog schedule={schedule} onClose={jest.fn()} />);
    await pick("Who covers", "Sam");
    // Berlin goes from 02:00 to 03:00 on this day.
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2099-03-29T02:30" } });
    fireEvent.change(screen.getByLabelText("Until"), { target: { value: "2099-03-30T09:00" } });
    expect(screen.getByText(/That time does not exist on this day/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add cover" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2099-03-29T03:30" } });
    expect(screen.getByRole("button", { name: "Add cover" })).toBeEnabled();
  });

  it("says which shift it was opened from, so a changed one is not replaced", async () => {
    replies["POST /api/on-call/schedules/sch-1/covers?shownUserId=me&shownCoverId=&shownFrom=2099-01-05T08%3A00%3A00.000Z&shownTo=2099-01-12T08%3A00%3A00.000Z"] = { schedule };
    show(<CoverDialog schedule={schedule} shift={{ ...schedule.onCallNow!, coverId: null }} onClose={jest.fn()} />);
    await pick("Who covers", "Sam");
    fireEvent.click(screen.getByRole("button", { name: "Add cover" }));
    await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith("Cover added"));
    expect(sent("POST")[0]!.url).toContain("?shownUserId=me&shownCoverId=&shownFrom=2099-01-05T08%3A00%3A00.000Z&shownTo=2099-01-12T08%3A00%3A00.000Z");
  });

  it("keeps the exact end of the shift in the hour that comes twice when clocks go back", async () => {
    // 02:30 in Berlin for the second time; the first was at 00:30 UTC.
    const endsAt = "2099-10-25T01:30:00.000Z";
    const shift = { ...schedule.onCallNow!, startsAt: "2099-10-19T07:00:00.000Z", endsAt, coverId: "00000000-0000-4000-8000-000000000001" };
    show(<CoverDialog schedule={schedule} shift={shift} onClose={jest.fn()} />);
    await pick("Who covers", "Sam");
    fireEvent.click(screen.getByRole("button", { name: "Add cover" }));
    await waitFor(() => expect(sent("POST")).toHaveLength(1));
    expect(sent("POST")[0]).toMatchObject({ url: expect.stringContaining(`shownCoverId=${shift.coverId}`), body: { userId: "sam", startsAt: shift.startsAt, endsAt } });
  });

  it("prefills in the schedule's zone, midnight included", () => {
    expect(localInputValue(new Date("2026-01-05T08:00:00Z"), "Europe/Berlin")).toBe("2026-01-05T09:00");
    expect(localInputValue(new Date("2026-01-04T23:00:00Z"), "Europe/Berlin")).toBe("2026-01-05T00:00");
  });

  it("marks who can only be paged by email in the cover dialog", async () => {
    replies["/api/on-call/people"] = { people: [{ ...me, inProject: true }, { ...sam, inProject: true, emailOnly: true }] };
    show(<CoverDialog schedule={schedule} onClose={jest.fn()} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/on-call/people", { headers: { [PICTURES_HEADER]: "1" } }));
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Who covers" }), { key: "Enter" });
    expect(await screen.findByRole("option", { name: "Sam, email only" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Maya (you)" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Maya.*email only/ })).toBeNull();
  });
});

describe("policy form", () => {
  it("an edit sends only what changed, so a service that moved to another policy meanwhile stays there", async () => {
    const onClose = jest.fn();
    replies["PATCH /api/on-call/policies/pol-1"] = { policy };
    show(<PolicyForm policy={{ ...policy, services: [{ id: "s-1", name: "Checkout" }] }} policies={[policy]} onClose={onClose} />);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Main" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(sent("PATCH")).toEqual([{ url: "/api/on-call/policies/pol-1", body: { name: "Main" } }]);
  });

  const save = () => fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  const calls = (value: unknown) => { replies["/api/on-call/calls/setup"] = { calls: value }; };
  const callSwitch = () => screen.findByRole("switch", { name: "Call people who don't answer" });

  it("turns calls on and names who of the people it pages has no number", async () => {
    calls({ included: true, noNumber: ["me", "sam", "priya"] });
    show(<PolicyForm policy={policy} policies={[policy]} onClose={jest.fn()} />);
    fireEvent.click(await callSwitch());
    expect(await screen.findByText(/^Not called, because they have no verified number: You, Sam\./)).toBeInTheDocument();
    save();
    await waitFor(() => expect(sent("PATCH")[0]?.body.callUnanswered).toBe(true));
  });

  it("does not offer calls outside the plan, but lets them be turned off", async () => {
    calls({ included: false, noNumber: ["me"] });
    const { unmount } = show(<PolicyForm policy={policy} policies={[policy]} onClose={jest.fn()} />);
    expect(await callSwitch()).toBeDisabled();
    expect(screen.getByText(/not included in your plan/)).toBeInTheDocument();
    unmount();
    show(<PolicyForm policy={{ ...policy, callUnanswered: true }} policies={[policy]} onClose={jest.fn()} />);
    expect(await callSwitch()).toBeEnabled();
    expect(screen.queryByText(/^Not called/)).toBeNull();
  });

  it("has no switch where no calls are made", async () => {
    calls(null);
    show(<PolicyForm policy={policy} policies={[policy]} onClose={jest.fn()} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/on-call/calls/setup", undefined));
    expect(screen.queryByText("Call people who don't answer")).toBeNull();
  });

  it("saves the wait shown before step 2 as the wait after step 1", async () => {
    show(<PolicyForm policy={policy} policies={[policy]} onClose={jest.fn()} />);
    expect(screen.getByLabelText("Minutes before step 2")).toHaveValue(5);
    expect(screen.getByLabelText("Minutes after the last step")).toHaveValue(10);
    fireEvent.change(screen.getByLabelText("Minutes before step 2"), { target: { value: "7" } });
    save();
    await waitFor(() => expect(sent("PATCH")[0]?.body.steps.map((step: { waitMinutes: number }) => step.waitMinutes)).toEqual([7, 10]));
  });

  it("removing step 1 keeps step 2 with its own wait", async () => {
    show(<PolicyForm policy={policy} policies={[policy]} onClose={jest.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove step 1" }));
    save();
    await waitFor(() => expect(sent("PATCH")[0]?.body.steps).toEqual([{ targetType: "user", targetId: "sam", waitMinutes: 10 }]));
  });

  it("removing a middle step keeps the waits shown on the other rows", async () => {
    const threeSteps: Policy = {
      ...policy,
      steps: [
        { targetType: "schedule", targetId: "sch-1", waitMinutes: 5, targetName: "Primary" },
        { targetType: "user", targetId: "sam", waitMinutes: 30, targetName: "Sam" },
        { targetType: "channel", targetId: "c-1", waitMinutes: 10, targetName: "Ops chat" },
      ],
    };
    show(<PolicyForm policy={threeSteps} policies={[threeSteps]} onClose={jest.fn()} />);
    expect(screen.getByLabelText("Minutes before step 2")).toHaveValue(5);
    expect(screen.getByLabelText("Minutes before step 3")).toHaveValue(30);
    expect(screen.getByLabelText("Minutes after the last step")).toHaveValue(10);
    fireEvent.click(screen.getByRole("button", { name: "Remove step 2" }));
    expect(screen.getByLabelText("Minutes before step 2")).toHaveValue(30);
    expect(screen.getByLabelText("Minutes after the last step")).toHaveValue(10);
    save();
    await waitFor(() => expect(sent("PATCH")[0]?.body.steps.map((step: { waitMinutes: number }) => step.waitMinutes)).toEqual([30, 10]));
  });

  it("keeps the next person in turn when another field is edited, and asks for the schedule before it", async () => {
    const onCall = { targetType: "schedule" as const, targetId: "sch-1", waitMinutes: 5 };
    const backup: Policy = { ...policy, steps: [{ ...onCall, targetName: "Primary" }, { ...onCall, next: true, targetName: "Primary" }] };
    show(<PolicyForm policy={backup} policies={[backup]} onClose={jest.fn()} />);
    expect(screen.getByRole("combobox", { name: "Who step 2 pages" })).toHaveTextContent("Next person in Primary");
    expect(screen.getByRole("button", { name: /^Send test page/ })).toBeEnabled();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Prod" } });
    save();
    await waitFor(() => expect(sent("PATCH")[0]?.body).toEqual({ name: "Prod" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Remove step 1" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Remove step 1" }));
    expect(screen.getByText("Page the schedule itself before the next person in it.")).toBeInTheDocument();
  });

  it("offers the next person in turn only after a step that pages the schedule", async () => {
    show(<PolicyForm policy={policy} policies={[policy]} onClose={jest.fn()} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/on-call/schedules", { headers: { [PICTURES_HEADER]: "1" } }));
    await pick("Who step 2 pages", "Next person in Primary");
    save();
    await waitFor(() => expect(sent("PATCH")[0]?.body.steps[1]).toEqual({ targetType: "schedule", targetId: "sch-1", waitMinutes: 10, next: true }));
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Who step 1 pages" }), { key: "Enter" });
    await screen.findByRole("option", { name: "Primary" });
    expect(screen.queryByRole("option", { name: "Next person in Primary" })).toBeNull();
  });

  it("says that one person is paged again, only when a step asks for the next person", async () => {
    show(<PolicyForm policy={policy} policies={[policy]} onClose={jest.fn()} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/on-call/schedules", { headers: { [PICTURES_HEADER]: "1" } }));
    expect(screen.queryByText(/If only one person can be paged/)).toBeNull();
    await pick("Who step 2 pages", "Next person in Primary");
    expect(screen.getByText(/If only one person can be paged in the schedules that page a next person, all steps repeat until someone acknowledges, up to 10 times\./)).toBeInTheDocument();
  });

  it("an added step must have a target before it can be saved", async () => {
    show(<PolicyForm policy={policy} policies={[policy]} onClose={jest.fn()} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/on-call/people", { headers: { [PICTURES_HEADER]: "1" } }));
    fireEvent.click(screen.getByRole("button", { name: "Step" }));
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    await pick("Who step 3 pages", "Ops chat");
    save();
    await waitFor(() => expect(sent("PATCH")[0]?.body.steps[2]).toEqual({ targetType: "channel", targetId: "c-1", waitMinutes: 5 }));
  });

  it("names the policy it takes over from", async () => {
    show(<PolicyForm policy={{ ...policy, id: "pol-2", name: "Other", wholeProject: false }} policies={[policy]} onClose={jest.fn()} />);
    expect(screen.queryByText(/^Replaces/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Used for" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "Whole project" }));
    expect(await screen.findByText("Replaces “Production” for the whole project.")).toBeInTheDocument();
  });

  it("tests only what is saved, and says who gets it", async () => {
    replies["POST /api/on-call/policies/pol-1/test"] = { people: [sam] };
    show(<PolicyForm policy={policy} policies={[policy]} onClose={jest.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /^Send test page/ }));
    await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith("Test page on its way to Sam"));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Changed" } });
    expect(screen.getByRole("button", { name: /^Send test page/ })).toBeDisabled();
  });

  it("creates a new policy once it has a name and someone to page", async () => {
    replies["POST /api/on-call/policies"] = { policy: { ...policy, id: "pol-9" } };
    show(<PolicyForm policies={[]} onClose={jest.fn()} />);
    expect(screen.getByText("New escalation policy")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create policy" })).toBeDisabled();
    expect(screen.getByText("Add a name.")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Primary" } });
    expect(screen.getByText("Pick who each step pages.")).toBeInTheDocument();
    await pick("Who step 1 pages", "Sam");
    expect(screen.getByRole("button", { name: "Create policy" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Create policy" }));
    await waitFor(() => expect(sent("POST")).toEqual([{ url: "/api/on-call/policies", body: { name: "Primary", steps: [{ targetType: "user", targetId: "sam", waitMinutes: 5 }], repeatCount: 1, askAgainMinutes: 60, callUnanswered: false, wholeProject: true, serviceIds: [] } }]));
  });

  it("does not offer a channel the server would refuse as a step", async () => {
    show(<PolicyForm policies={[]} onClose={jest.fn()} />);
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Who step 1 pages" }), { key: "Enter" });
    expect(await screen.findByRole("option", { name: "Ops chat" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "PagerDuty" })).toBeNull();
  });

  it("refuses a wait outside one day and allows at most five steps", () => {
    show(<PolicyForm policy={policy} policies={[policy]} onClose={jest.fn()} />);
    fireEvent.change(screen.getByLabelText("Minutes after the last step"), { target: { value: "1441" } });
    expect(screen.getByText("Waits must be 1 to 1440 minutes.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Minutes after the last step"), { target: { value: "10" } });
    expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled();
    for (let i = 0; i < 3; i += 1) fireEvent.click(screen.getByRole("button", { name: "Step" }));
    expect(screen.getByText("A policy has at most 5 steps.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Step" })).toBeDisabled();
  });

  it("assigns a service, names the policy it replaces for it, and unassigns it again", async () => {
    const service = { id: "s-1", name: "Checkout" };
    const editing: Policy = { ...policy, wholeProject: false };
    const other: Policy = { ...policy, id: "pol-2", name: "Other", wholeProject: false, services: [service] };
    replies["PATCH /api/on-call/policies/pol-1"] = { policy: editing };
    show(<PolicyForm policy={editing} policies={[other]} onClose={jest.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Used for" }));
    const box = await screen.findByRole("checkbox", { name: "Checkout" });
    fireEvent.click(box);
    expect(await screen.findByText("Replaces “Other” for Checkout.")).toBeInTheDocument();
    fireEvent.click(box);
    await waitFor(() => expect(screen.queryByText(/^Replaces/)).toBeNull());
    fireEvent.click(box);
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(sent("PATCH")[0]?.body).toEqual({ serviceIds: ["s-1"] }));
  });

  it("closes without saving when cancelled or when nothing changed", () => {
    const onClose = jest.fn();
    show(<PolicyForm policy={policy} policies={[policy]} onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
    expect(sent("PATCH")).toEqual([]);
  });
});

describe("paged severities", () => {
  it("adds one to the list, and never lets the last one go", async () => {
    replies["/api/on-call/policies"] = { policies: [policy], severities: ["sev1"], defaultSeverities: ["sev1", "sev2"], usesDefault: false };
    show(<PoliciesPanel canConfigure canManage header={() => null} />);
    expect(await screen.findByRole("checkbox", { name: "SEV1" })).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "SEV3" }));
    await waitFor(() => expect(sent("PUT")).toEqual([{ url: "/api/on-call/settings", body: { severities: ["sev1", "sev3"] } }]));
  });

  it("takes the next change only once the last one is on screen, so none is lost", async () => {
    replies["/api/on-call/policies"] = { policies: [policy], severities: ["sev1"], defaultSeverities: ["sev1", "sev2"], usesDefault: false };
    show(<PoliciesPanel canConfigure canManage header={() => null} />);
    const sev3 = await screen.findByRole("checkbox", { name: "SEV3" });
    let refresh!: () => void;
    fetchMock.mockImplementationOnce(async () => ({ ok: true, status: 200, json: async () => ({ success: true }) }))
      .mockImplementationOnce(() => new Promise((resolve) => { refresh = () => resolve({ ok: true, status: 200, json: async () => ({ policies: [policy], severities: ["sev1", "sev3"], defaultSeverities: ["sev1", "sev2"], usesDefault: false }) }); }));
    fireEvent.click(sev3);
    await waitFor(() => expect(refresh).toBeDefined());
    expect(screen.getByRole("checkbox", { name: "SEV4" })).toBeDisabled();
    refresh();
    await waitFor(() => expect(screen.getByRole("checkbox", { name: "SEV4" })).toBeEnabled());
    fireEvent.click(screen.getByRole("checkbox", { name: "SEV4" }));
    await waitFor(() => expect(sent("PUT").at(-1)!.body).toEqual({ severities: ["sev1", "sev3", "sev4"] }));
  });
});

describe("use for this project", () => {
  const unused: Policy = { ...policy, wholeProject: false };
  const listed = (policies: Policy[]) => { replies["/api/on-call/policies"] = { policies, severities: ["sev1", "sev2"], defaultSeverities: ["sev1", "sev2"], usesDefault: true }; };

  it("covers the project with an unused policy in one click, and sends nothing else", async () => {
    listed([unused]);
    show(<PoliciesPanel canConfigure canManage={false} header={() => null} />);
    fireEvent.click(await screen.findByRole("button", { name: "Use for this project: Production" }));
    await waitFor(() => expect(sent("PATCH")).toEqual([{ url: "/api/on-call/policies/pol-1", body: { wholeProject: true, keepCurrent: true } }]));
  });

  it("is not offered while another policy pages for the project, or to someone who may only read", async () => {
    listed([unused, { ...policy, id: "pol-2", name: "Current" }]);
    const { unmount } = show(<PoliciesPanel canConfigure canManage={false} header={() => null} />);
    expect(await screen.findByText("Not used")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /for this project/ })).toBeNull();
    unmount();
    listed([unused]);
    show(<PoliciesPanel canConfigure={false} canManage={false} header={() => null} />);
    expect(await screen.findByText("Not used")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /for this project/ })).toBeNull();
    expect(screen.getByRole("checkbox", { name: "SEV2" })).toBeDisabled();
  });
});

describe("page log", () => {
  it("lists pages with their result and the numbers", async () => {
    replies["/api/on-call/pages?limit=200"] = {
      pages: [page({ incident: { id: "i-1", number: 12, title: "Checkout is down" } }), page({ id: "d-2", status: "failed", kind: "fallback", person: me }), page({ id: "d-3", joinedIncidentNumber: 12 }), page({ id: "d-4", step: 2, note: "Failing again" }), page({ id: "d-5", step: null, quiet: true, note: "Failing again, told without an alarm" })],
      stats: { acknowledged: 3, medianAcknowledgeMinutes: 4.4, people: [{ ...sam, pages: 5, nightPages: 2 }] },
    };
    show(<PageLogPanel header={() => null} />);
    expect(await screen.findByRole("link", { name: "#12 Checkout is down" })).toHaveAttribute("href", "/incidents/i-1");
    expect(screen.getByText("Failed")).toBeInTheDocument();
    expect(screen.getByText("Sent together with #12")).toBeInTheDocument();
    expect(screen.getByText("Step 2. Failing again")).toBeInTheDocument();
    expect(screen.getByText("Failing again, told without an alarm")).toBeInTheDocument();
    expect(screen.getByText("4 min")).toBeInTheDocument();
    expect(screen.getByText("Pages per person: Sam 5 (2 at night)")).toBeInTheDocument();
  });
});

describe("calls in the page log", () => {
  it.each([
    [{ callResult: "acknowledged" }, "Acknowledged"], [{ callResult: "answered" }, "Answered, not acknowledged"], [{ callResult: "not_answered" }, "Not answered"],
    [{ callResult: "failed", status: "failed" }, "Call failed"], [{ callResult: "limit", status: "skipped" }, "Not called, monthly calls used up"], [{ callResult: "plan", status: "skipped" }, "Not called, not in your plan"],
    [{}, "Called"], [{ status: "pending" }, "Calling"], [{ status: "cancelled" }, "Not needed"],
  ] as Array<[Partial<Page>, string]>)("%o reads %s", (over, text) => {
    show(<PageStatus page={page({ method: "call", ...over })} />);
    expect(screen.getByText(text)).toBeInTheDocument();
  });
});

describe("incident paging", () => {
  const now = Date.now();
  const paging = (over: Partial<Paging> = {}): Paging => ({ status: "paging", position: 1, pagedNow: page(), next: { at: new Date(now + 4 * 60_000 + 5_000).toISOString(), type: "user", name: "Priya" } as Paging["next"], pages: [page()], ...over });
  const card = (props: Partial<Parameters<typeof IncidentPagingCard>[0]> = {}) => show(<IncidentPagingCard incidentId="i-1" number={12} open needsSomeone canUpdate {...props} />);
  const answer = (value: Paging | null, notPaged: NotPaged | null = null) => { replies["/api/sre/incidents/i-1/paging"] = { paging: value, notPaged }; };

  it("escalates from the step on screen", async () => {
    answer(paging({ runId: "r-1" }));
    card();
    expect(await screen.findByText(/^Paging Sam\. Priya in \d min\.$/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "About paging" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Escalate now" }));
    await waitFor(() => expect(sent("POST")).toEqual([{ url: "/api/sre/incidents/i-1/paging", body: { action: "escalate", runId: "r-1", position: 1 } }]));
  });

  // The page moves on by itself: the server refuses the older step instead of passing the newer one.
  it("passes the step that was on screen when the list was opened", async () => {
    answer(paging({ runId: "r-1" }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><IncidentPagingCard incidentId="i-1" number={12} open needsSomeone canUpdate /></QueryClientProvider>);
    await screen.findByText(/^Paging Sam\./);
    fireEvent.keyDown(screen.getByRole("button", { name: "Pass to..." }), { key: "Enter" });
    const person = await screen.findByRole("menuitem", { name: "Sam" });
    answer(paging({ runId: "r-2", position: 2, pagedNow: page({ person: me }) }));
    await act(async () => { await client.invalidateQueries(); });
    expect(await screen.findByText(/^Paging you\./)).toBeInTheDocument();
    fireEvent.click(person);
    await waitFor(() => expect(sent("POST")).toEqual([{ url: "/api/sre/incidents/i-1/paging", body: { action: "pass", userId: "sam", runId: "r-1", position: 1 } }]));
  });

  it("says who was told without an alarm, and when it rings", async () => {
    const told = page({ step: null, quiet: true, note: "Failing again, told without an alarm" });
    answer(paging({ position: 0, pagedNow: told, pages: [told], next: { at: new Date(now + 4 * 60_000 + 5_000).toISOString(), type: "user", name: "Sam" } }));
    card();
    expect(await screen.findByText(/^Sam was told without an alarm\. Sam in \d min\.$/)).toBeInTheDocument();
    expect(screen.getByText("Failing again, told without an alarm")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Escalate now" })).toBeNull();
  });

  it("once acknowledged keeps the pages but offers no action, even before the run has ended", async () => {
    answer(paging());
    card({ needsSomeone: false });
    expect(within(await screen.findByTestId("incident-paging")).getByText("Sam")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Paging has stopped.");
  });

  it("asks the person who acknowledged, and tells others who is asked and what follows", async () => {
    const asked = paging({ status: "acknowledged", pagedNow: null, question: { person: me }, pages: [page({ kind: "question", step: null, person: me })] });
    answer(asked);
    const { unmount } = card({ needsSomeone: false, runId: "r-1" });
    expect(await screen.findByText(/^Still working on this\? Without an answer, Priya is paged in \d min\.$/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Still on it" }));
    await waitFor(() => expect(mockAcknowledge.mock.calls.map(([input]) => input)).toEqual([{ incidentId: "i-1", runId: "r-1" }]));
    unmount();
    answer({ ...asked, question: { person: sam } });
    const other = card({ needsSomeone: false });
    expect(await screen.findByText(/^Sam was asked if they are still working on this\. Without an answer, Priya is paged in \d min\.$/)).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
    other.unmount();
    card({ needsSomeone: false, open: false });
    expect(await screen.findByRole("status")).toHaveTextContent("Paging has stopped.");
  });

  it("lists the incidents paged together with this one while it needs someone", async () => {
    answer(paging({ others: [{ id: "i-2", runId: "r-2", number: 13, title: "Payments failing" }] }));
    const { unmount } = card({ runId: "r-1" });
    expect(await screen.findByRole("link", { name: "#13 Payments failing" })).toHaveAttribute("href", "/incidents/i-2");
    // Beside the list, never without it: it answers for these incidents only.
    fireEvent.click(screen.getByRole("button", { name: "Acknowledge all (2)" }));
    await waitFor(() => expect(mockAcknowledge.mock.calls.map(([input]) => input)).toEqual([{ incidentId: "i-1", runId: "r-1" }, { incidentId: "i-2", runId: "r-2" }]));
    unmount();
    card({ needsSomeone: false });
    await screen.findByTestId("incident-paging");
    expect(screen.queryByText("You were also paged for")).toBeNull();
    expect(screen.queryByRole("button", { name: /Acknowledge all/ })).toBeNull();
  });

  it("says that nobody was paged again after it was reopened", async () => {
    answer(paging({ status: "acknowledged" }), { reason: "severity_not_paged", severity: "sev3", reopened: true });
    card();
    expect(await screen.findByTestId("not-paged")).toHaveTextContent("After it was reopened, nobody was paged. SEV3 incidents don't page anyone in this project.");
  });

  it("a reader sees who is paged without the actions", async () => {
    answer(paging());
    card({ canUpdate: false });
    expect(await screen.findByRole("status")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("before the first page it can be passed on but not escalated", async () => {
    answer(paging({ position: 0, pagedNow: null, pages: [] }));
    card();
    expect(await screen.findByText("Nobody has been paged yet.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Pass to..." })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Escalate now" })).toBeNull();
  });

  it("marks people who can only be paged by email in the Pass to menu", async () => {
    answer(paging());
    replies["/api/on-call/people"] = {
      people: [{ ...me, inProject: true }, { ...sam, inProject: true, emailOnly: true }, { id: "priya", name: "Priya", inProject: true }],
    };
    card();
    await screen.findByText(/^Paging Sam\. Priya in \d min\.$/);
    fireEvent.keyDown(await screen.findByRole("button", { name: /Pass to/ }), { key: "Enter" });
    expect(within(await screen.findByRole("menuitem", { name: /Sam/ })).getByText("Email only")).toBeInTheDocument();
    expect(within(screen.getByRole("menuitem", { name: /Priya/ })).queryByText("Email only")).toBeNull();
    expect(within(screen.getByRole("menuitem", { name: "You" })).queryByText("Email only")).toBeNull();
  });

  it("explains paging with Escalate now only once a step has gone out, and shows no help to readers or after acknowledgement", async () => {
    answer(paging());
    const first = card();
    fireEvent.click(await screen.findByRole("button", { name: "About paging" }));
    let help = await screen.findByRole("dialog", { name: "About paging" });
    expect(help).toHaveTextContent("Escalate now pages the next step without waiting.");
    first.unmount();

    answer(paging({ position: 0, pagedNow: null, pages: [] }));
    const second = card();
    fireEvent.click(await screen.findByRole("button", { name: "About paging" }));
    help = await screen.findByRole("dialog", { name: "About paging" });
    expect(help).not.toHaveTextContent("Escalate now");
    expect(help).toHaveTextContent("The first step is still paged when it is due.");
    second.unmount();

    answer(paging());
    const reader = card({ canUpdate: false });
    await screen.findByRole("status");
    expect(screen.queryByRole("button", { name: "About paging" })).toBeNull();
    reader.unmount();

    answer(paging());
    const acknowledged = card({ needsSomeone: false });
    await screen.findByTestId("incident-paging");
    expect(screen.queryByRole("button", { name: "About paging" })).toBeNull();
    acknowledged.unmount();
  });

  const production = { id: "pol-1", name: "Production" };
  it.each<[NotPaged, string, string | null]>([
    [{ reason: "no_policy" }, "Nobody was paged. No escalation policy covers this incident.", "Set up a policy"],
    [{ reason: "not_in_plan" }, "Nobody was paged. On-call is not in your plan.", null],
    [{ reason: "severity_not_paged", severity: "sev3" }, "Nobody was paged. SEV3 incidents don't page anyone in this project.", "Change severities"],
    [{ reason: "opened_before_policy", policy: production }, "Nobody was paged. It opened before the policy Production covered it.", null],
    [{ reason: "acknowledged" }, "Nobody was paged before the incident was acknowledged.", null],
    [{ reason: "resolved" }, "Nobody was paged before the incident was resolved.", null],
    [{ reason: "severity_lowered" }, "Nobody was paged before its severity was lowered.", null],
    [{ reason: "too_old" }, "Nobody was paged. Paging doesn't start for an incident that has been open for more than 2 days.", null],
  ])("says that nobody was paged: %j", async (why, text, fix) => {
    answer(null, why);
    const { unmount } = card({ canConfigure: true });
    expect(await screen.findByTestId("not-paged")).toHaveTextContent(fix ? `${text} ${fix}` : text);
    expect(screen.queryAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")])).toEqual(fix ? [[fix, "/on-call?tab=policies"]] : []);
    expect(screen.queryByRole("button")).toBeNull();
    unmount();
    card();
    expect((await screen.findByTestId("not-paged")).textContent).toBe(text);
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("shows nothing while a page may still go out", async () => {
    answer(null);
    const { container } = card();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it.each<[NotPaged, string]>([
    [{ reason: "maintenance" }, "Paging waits until the maintenance ends."],
    [{ reason: "checks_off" }, "Paging waits while every check behind this incident is paused or deleted."],
  ])("adds why the first page waits, until someone takes the incident: %j", async (why, text) => {
    answer(paging({ position: 0, pagedNow: null, pages: [] }), why);
    const { unmount } = card();
    expect((await screen.findByTestId("not-paged")).textContent).toBe(text);
    expect(screen.getByRole("status")).toHaveTextContent("Nobody has been paged yet.");
    expect(screen.getByRole("button", { name: "Pass to..." })).toBeInTheDocument();
    unmount();
    card({ needsSomeone: false });
    expect(await screen.findByRole("status")).toHaveTextContent("Paging has stopped.");
    expect(screen.queryByTestId("not-paged")).toBeNull();
  });

  it("adds that no step reached anyone, with the policy to edit while it exists", async () => {
    const tried = paging({ status: "exhausted", pagedNow: null, next: null, pages: [page({ status: "nobody", person: null })] });
    answer(tried, { reason: "nobody_reachable", policy: production });
    const { unmount } = card({ canConfigure: true });
    expect((await screen.findByTestId("not-paged")).textContent).toBe("No step of Production reached anyone. Edit the policy");
    expect(screen.getByRole("status")).toHaveTextContent("Every step was tried and nobody acknowledged.");
    unmount();
    answer(tried, { reason: "nobody_reachable", policy: null });
    card({ canConfigure: true });
    expect((await screen.findByTestId("not-paged")).textContent).toBe("No step of the policy reached anyone.");
  });

  it("reads why again once someone takes the incident", async () => {
    answer(null);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = (needsSomeone: boolean) => <QueryClientProvider client={client}><IncidentPagingCard incidentId="i-1" number={12} open needsSomeone={needsSomeone} canUpdate /></QueryClientProvider>;
    const { rerender } = render(view(true));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    answer(null, { reason: "acknowledged" });
    rerender(view(false));
    expect(await screen.findByText("before the incident was acknowledged.", { exact: false })).toBeInTheDocument();
  });

  it("says so when the next step is due, and when every step was tried", () => {
    expect(pagingText(paging({ next: { at: new Date(now - 1).toISOString(), type: "admins", name: null } as Paging["next"] }), now)).toBe("Paging Sam. Project admins now.");
    expect(pagingText(paging({ status: "exhausted", next: null }), now)).toBe("Every step was tried and nobody acknowledged.");
    expect(inMinutes(new Date(now + 1_000).toISOString(), now)).toBe("in 1 min");
    expect(inMinutes(new Date(now + 30 * 60_000 + 15_000).toISOString(), now)).toBe("in 30 min");
  });
});

describe("shift times", () => {
  const day = { start: new Date(2027, 0, 5), end: new Date(2027, 0, 6) };
  const at = (date: number, hour: number) => new Date(2027, 0, date, hour).toISOString();
  it("shows only the part of a shift that falls on the day", () => {
    expect(dayPart({ startsAt: at(1, 9), endsAt: at(9, 9) }, day)).toBe("All day");
    expect(dayPart({ startsAt: at(5, 0), endsAt: at(6, 0) }, day)).toBe("All day");
    expect(dayPart({ startsAt: at(1, 9), endsAt: at(5, 9) }, day)).toMatch(/^Until 0?9:00/);
    expect(dayPart({ startsAt: at(5, 9), endsAt: at(9, 9) }, day)).toMatch(/^From 0?9:00/);
    expect(dayPart({ startsAt: at(5, 9), endsAt: at(5, 11) }, day)).toMatch(/^0?9:00.* to 11:00/);
  });
  it("never says more time is left than there is", () => {
    const now = Date.now();
    const left = (minutes: number) => timeLeft(new Date(now + minutes * 60_000).toISOString(), now);
    expect([left(7 * 1440 - 1), left(47 * 60), left(90), left(59.9), left(0.2), left(-5)]).toEqual(["6 days left", "47 h left", "1 h left", "59 min left", "1 min left", "1 min left"]);
  });
  it("shows the time of a shift only when it is not the usual handoff", () => {
    const usual = { handoffTime: "09:00", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone };
    expect(shiftStart(new Date(2027, 0, 4, 9).toISOString(), usual)).not.toMatch(/:/);
    expect(shiftStart(new Date(2027, 0, 4, 11, 30).toISOString(), usual)).toMatch(/:/);
    // Usual there, but another time, and maybe another day, on the viewer's clock.
    expect(shiftStart("2027-01-03T10:00:00.000Z", { handoffTime: "00:00", timezone: "Pacific/Kiritimati" })).toMatch(/:/);
  });
  it("names the day of an entry only as far as needed", () => {
    const now = new Date(2027, 0, 5, 12);
    expect(logTime(at(5, 9), now)).toMatch(/^0?9:00/);
    expect(logTime(at(4, 23), now)).toMatch(/^Yesterday, 11:00|^Yesterday, 23:00/);
    expect(logTime(at(2, 9), now)).not.toMatch(/2027/);
    expect(logTime(new Date(2026, 11, 21, 9).toISOString(), now)).toMatch(/2026/);
  });
  it("names the date once when a shift ends on the day it starts", () => {
    expect(shiftRange({ startsAt: at(5, 9), endsAt: at(5, 11) }).match(/\b5\b/g)).toHaveLength(1);
  });
});

describe("the strip of the next 14 days", () => {
  const now = Date.parse("2027-01-04T12:00:00.000Z");
  const on = (days: number) => new Date(now + days * 86_400_000).toISOString();
  it("says who is on call when, with the time nobody has", () => {
    show(<ShiftStrip schedule={{ ...schedule, shifts: [{ person: me, startsAt: on(-3), endsAt: on(4), cover: false, coverId: null }, { person: sam, startsAt: on(9), endsAt: on(20), cover: false, coverId: null }] }} now={now} currentUserId="me" />);
    expect(screen.getByRole("img").getAttribute("aria-label")).toMatch(/^Next 14 days: You, Nobody from .*8.*, Sam from .*13/);
    expect(screen.getByText("Nobody")).toBeInTheDocument();
  });
  it("shows nothing when an older answer has no shifts, instead of naming nobody", () => {
    const { container } = show(<ShiftStrip schedule={schedule} now={now} currentUserId="me" />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("a schedule's side panel", () => {
  const ahead = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
  it("lists who follows without the running shift, and the time nobody has", async () => {
    const running = { person: me, startsAt: ahead(-1), endsAt: ahead(6), cover: false, coverId: null };
    replies["/api/on-call/schedules/sch-1"] = { schedule: { ...schedule, onCallNow: running, shifts: [running, { person: sam, startsAt: ahead(8), endsAt: ahead(40), cover: true }] } };
    show(<ScheduleDetail id="sch-1" canManage />);
    const next = within(await screen.findByRole("list", { name: "Next shifts" })).getAllByRole("listitem").map((row) => row.textContent);
    expect(next).toHaveLength(2);
    expect(next[0]).toMatch(/^Nobody/);
    expect(next[1]).toMatch(/^SamCover/);
    expect(screen.getByRole("progressbar", { name: "Time left in this shift" })).toHaveAttribute("aria-valuetext", "5 days left");
    expect(screen.getByRole("heading", { level: 2, name: new Date().toLocaleDateString("en-US", { weekday: "long", day: "numeric", month: "long" }) })).toBeInTheDocument();
  });
  it("keeps every cover one press away when there are many", async () => {
    const covers = [1, 2, 3, 4, 5].map((day) => ({ id: `c-${day}`, person: { id: `p-${day}`, name: `Person ${day}` }, startsAt: ahead(day), endsAt: ahead(day + 1) }));
    replies["/api/on-call/schedules/sch-1"] = { schedule: { ...schedule, covers, shifts: [] } };
    show(<ScheduleDetail id="sch-1" canManage />);
    expect(await screen.findAllByRole("button", { name: /^Remove cover by/ })).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "Show all 5" }));
    expect(screen.getAllByRole("button", { name: /^Remove cover by/ })).toHaveLength(5);
  });
});

describe("calendar", () => {
  const today = new Date();
  const at = (days: number, hour: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + days, hour).toISOString();
  const shifts: CalendarShift[] = [
    { person: me, startsAt: at(-40, 9), endsAt: at(1, 9), coverId: null, coveringFor: [] },
    { person: sam, startsAt: at(1, 9), endsAt: at(2, 9), coverId: "c-9", coveringFor: [me] },
    { person: null, startsAt: at(2, 9), endsAt: at(60, 9), coverId: null, coveringFor: [] },
  ];
  const viewer = { ...schedule, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  const move = (key: string) => fireEvent.keyDown(screen.getByRole("grid"), { key });

  it("walks the days with the arrow keys and adds cover for the shift or removes it", async () => {
    calendar = shifts;
    show(<ScheduleCalendar schedule={viewer} canCover currentUserId="me" />);
    const first = await screen.findByRole("button", { name: /, today, You$/ });
    expect(first).toHaveAttribute("aria-current", "date");
    fireEvent.click(screen.getByRole("button", { name: "Add cover" }));
    // A shift that runs already is covered from now, not from its start.
    expect(Date.parse(((await screen.findByLabelText("From")) as HTMLInputElement).value)).toBeGreaterThan(today.getTime() - 120_000);
    expect(screen.getByLabelText("Until")).toHaveValue(localInputValue(new Date(at(1, 9)), viewer.timezone));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    move("ArrowRight");
    await waitFor(() => expect(document.activeElement).toHaveAccessibleName(/, Sam, covering for you$/));
    fireEvent.click(await screen.findByRole("button", { name: "Remove cover" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove cover" }));
    await waitFor(() => expect(sent("DELETE")).toEqual([{ url: "/api/on-call/schedules/sch-1/covers/c-9", body: undefined }]));
    move("ArrowRight");
    await waitFor(() => expect(document.activeElement).toHaveAccessibleName(/, Nobody$/));
    move("Home");
    expect(document.activeElement).toHaveAccessibleName(/, Nobody$/);
  });

  it("asks before removing cover in the calendar", async () => {
    calendar = shifts;
    show(<ScheduleCalendar schedule={viewer} canCover currentUserId="me" />);
    move("ArrowRight");
    await waitFor(() => expect(document.activeElement).toHaveAccessibleName(/, Sam, covering for you$/));
    fireEvent.click(await screen.findByRole("button", { name: "Remove cover" }));
    let dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep it" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(sent("DELETE")).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Remove cover" }));
    dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove cover" }));
    await waitFor(() => expect(sent("DELETE")).toEqual([{ url: "/api/on-call/schedules/sch-1/covers/c-9", body: undefined }]));
  });

  it("names the whole cover when newer cover splits it in the calendar", async () => {
    calendar = shifts;
    const whole = { id: "c-9", person: sam, startsAt: at(1, 9), endsAt: at(20, 9) };
    show(<ScheduleCalendar schedule={{ ...viewer, covers: [whole] }} canCover currentUserId="me" />);
    move("ArrowRight");
    fireEvent.click(await screen.findByRole("button", { name: "Remove cover" }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(shiftRange(whole));
  });

  it("moves by month and back to today, without actions in the past or for someone who cannot cover", async () => {
    calendar = shifts;
    const { unmount } = show(<ScheduleCalendar schedule={viewer} canCover currentUserId="me" />);
    const title = screen.getByRole("heading", { level: 2 }).textContent;
    fireEvent.click(await screen.findByRole("button", { name: "Next month" }));
    expect(screen.getByRole("heading", { level: 2 }).textContent).not.toBe(title);
    fireEvent.click(screen.getByRole("button", { name: "Previous month" }));
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(title);
    expect(await screen.findByRole("button", { name: /, today, You$/ })).toHaveAttribute("tabindex", "0");
    fireEvent.click(screen.getByRole("button", { name: "Previous month" }));
    expect(await screen.findByText(/Past days follow the current rotation/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Today" }));
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(title);
    unmount();
    show(<ScheduleCalendar schedule={viewer} canCover={false} currentUserId="me" />);
    await screen.findByRole("button", { name: /, today, You$/ });
    expect(screen.queryByRole("button", { name: "Add cover" })).not.toBeInTheDocument();
  });

  it("says that it could not be loaded instead of showing nobody", async () => {
    calendar = null;
    show(<ScheduleCalendar schedule={schedule} canCover currentUserId="me" />);
    expect(await screen.findByText(/could not be loaded/)).toBeInTheDocument();
    expect(screen.queryByText("Nobody")).not.toBeInTheDocument();
    expect(screen.getByText(/The schedule uses Europe\/Berlin/)).toBeInTheDocument();
    calendar = shifts;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: /, today, You$/ })).toBeInTheDocument();
  });
});

describe("on-call tabs", () => {
  it("shows schedules by default, ignores an unknown tab and switches with the query", async () => {
    mockSearch = "tab=unexpected";
    show(<OnCallTabs canConfigure canManage paging projectName="Storefront" />);
    expect(await screen.findByText("Primary")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Schedules" })).toHaveAttribute("data-state", "active");
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Escalation policies" }), { button: 0 });
    expect(mockReplace).toHaveBeenCalledWith("/on-call?tab=policies", { scroll: false });
  });

  it("opens the requested tab, hides configuration for readers, and returns to schedules", async () => {
    mockSearch = "tab=policies";
    show(<OnCallTabs canConfigure={false} canManage={false} paging projectName="Storefront" />);
    expect(await screen.findByText("Production")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Escalation policies" })).toHaveAttribute("data-state", "active");
    expect(screen.queryByRole("button", { name: "New policy" })).toBeNull();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Schedules" }), { button: 0 });
    expect(mockReplace).toHaveBeenCalledWith("/on-call?tab=schedules", { scroll: false });
  });

  it("opens the page log tab", async () => {
    mockSearch = "tab=log";
    replies["/api/on-call/pages?limit=200"] = { pages: [], stats: { acknowledged: 0, medianAcknowledgeMinutes: null, people: [] } };
    show(<OnCallTabs canConfigure canManage paging projectName="Storefront" />);
    expect(await screen.findByText("No pages yet")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Page log" })).toHaveAttribute("data-state", "active");
  });
});

describe("setting up on-call", () => {
  const onCall = { targetType: "schedule" as const, targetId: "sch-1", waitMinutes: 5, targetName: "Primary" };
  const made: Policy = { ...policy, repeatCount: 0, steps: [onCall, { ...onCall, next: true }] };
  const nothing = () => {
    replies["/api/on-call/schedules"] = { schedules: [] };
    replies["/api/on-call/policies"] = { ...(replies["/api/on-call/policies"] as object), policies: [] };
  };
  const tabs = (over: Partial<React.ComponentProps<typeof OnCallTabs>> = {}) => show(<OnCallTabs canConfigure canManage paging projectName="Storefront" {...over} />);
  const intro = "One person is woken. Everyone else sleeps.";

  it("explains on-call first, and says what will happen while the form is filled in", async () => {
    nothing();
    tabs();
    await screen.findByText(intro);
    for (const word of ["This is a schedule.", "This is an escalation policy.", "This is called acknowledging."]) expect(screen.getByText(new RegExp(word))).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Advanced settings" })).toHaveAttribute("href", "/on-call?tab=schedules");
    fireEvent.click(screen.getByRole("button", { name: "Set up on-call" }));
    const preview = (await screen.findByText("If Storefront breaks now")).parentElement!;
    expect(preview).toHaveTextContent("You are paged at once, then again every 5 min until someone acknowledges, up to 10 pages. After the first 5 min, the other project admins are told too. Add a second person to have a backup.");
    await pick("1. People who take turns", "Sam");
    expect(preview).toHaveTextContent("If nobody answers in 5 min, Sam is paged too. After 5 min more, every project admin is paged.");
    expect(screen.getByText(/^First turn, until/)).toBeInTheDocument();
    expect(screen.getByText(/^Next turn, from/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("3. If nobody answers in"), { target: { value: "0" } });
    expect(screen.getByRole("button", { name: "Save and test" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("3. If nobody answers in"), { target: { value: "10" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and test" }));
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith("/on-call?setup=1", { scroll: false }));
    expect(sent("POST")).toEqual([{ url: "/api/on-call/setup", body: { rotation: "weekly", handoffTime: "09:00", handoffWeekday: 1, timezone: expect.any(String), memberIds: ["me", "sam"], waitMinutes: 10 } }]);
  });

  it("keeps the order people are put in, and saves daily turns without a weekday", async () => {
    nothing();
    tabs();
    fireEvent.click(await screen.findByRole("button", { name: "Set up on-call" }));
    const preview = (await screen.findByText("If Storefront breaks now")).parentElement!;
    await pick("1. People who take turns", "Sam");
    fireEvent.click(screen.getByRole("button", { name: "Move Sam up" }));
    expect(preview).toHaveTextContent("Sam is paged at once. If nobody answers in 5 min, you are paged too.");
    await pick("How often the turn changes", "Every day");
    expect(screen.queryByRole("combobox", { name: "Weekday the turn changes" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save and test" }));
    await waitFor(() => expect(sent("POST")).toEqual([{ url: "/api/on-call/setup", body: expect.objectContaining({ rotation: "daily", handoffWeekday: null, memberIds: ["sam", "me"] }) }]));
  });

  it("says after the test that one person is paged again, and asks how long to wait for that", async () => {
    nothing();
    const { unmount } = tabs();
    fireEvent.click(await screen.findByRole("button", { name: "Set up on-call" }));
    await screen.findByText("If Storefront breaks now");
    expect(screen.getByText("minutes, page you again.")).toBeInTheDocument();
    await pick("1. People who take turns", "Sam");
    expect(screen.getByText("minutes, also page the next person in turn.")).toBeInTheDocument();
    unmount();

    replies["POST /api/on-call/policies/pol-1/test"] = { people: [me] };
    show(<OnCallTest policy={made} schedule={{ ...schedule, members: [me], next: null }} projectName="Storefront" />);
    fireEvent.click(screen.getByRole("button", { name: /^Send test page/ }));
    await screen.findByRole("heading", { name: "You are on call" });
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual(expect.arrayContaining(["At onceWhoever is on call", "Every 5 minThe same person again, up to 10 pages", "After 5 minThe other project admins"]));
  });

  it.each<[string, Partial<Schedule>, string]>([
    ["one of two people cannot be paged", { unavailable: [sam] }, "Every 5 minThe same person again, up to 10 pages"],
    ["someone covers for the one person", { members: [me], onCallNow: { ...schedule.onCallNow!, person: sam, cover: true } }, "After 5 minThe next person in turn"],
  ])("says who is paged after the test when %s", async (_, over, text) => {
    replies["POST /api/on-call/policies/pol-1/test"] = { people: [me] };
    show(<OnCallTest policy={made} schedule={{ ...schedule, ...over }} projectName="Storefront" />);
    fireEvent.click(screen.getByRole("button", { name: /^Send test page/ }));
    await screen.findByRole("heading", { name: "Who is paged, in order" });
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toContain(text);
  });

  it("leads from the saved form to the test step", async () => {
    nothing();
    const ui = () => <QueryClientProvider client={client}><OnCallTabs canConfigure canManage paging projectName="Storefront" /></QueryClientProvider>;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(ui());
    fireEvent.click(await screen.findByRole("button", { name: "Set up on-call" }));
    await screen.findByText("If Storefront breaks now");
    replies["/api/on-call/schedules"] = { schedules: [schedule] };
    replies["/api/on-call/policies"] = { ...(replies["/api/on-call/policies"] as object), policies: [made] };
    mockReplace.mockImplementationOnce((url: string) => { mockSearch = url.split("?")[1]!; rerender(ui()); });
    fireEvent.click(screen.getByRole("button", { name: "Save and test" }));
    expect(await screen.findByText("Schedule made")).toBeInTheDocument();
    expect(screen.queryByText("Who should we wake?")).toBeNull();
    expect(screen.getByRole("button", { name: /^Send test page/ })).toBeEnabled();
  });

  it("keeps the form open when saving fails", async () => {
    nothing();
    replies["POST /api/on-call/setup"] = { error: "This project already has an escalation policy." };
    tabs();
    fireEvent.click(await screen.findByRole("button", { name: "Set up on-call" }));
    await screen.findByText("If Storefront breaks now");
    fireEvent.click(screen.getByRole("button", { name: "Save and test" }));
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("This project already has an escalation policy."));
    expect(mockReplace).not.toHaveBeenCalled();
    expect(screen.getByText("Who should we wake?")).toBeInTheDocument();
  });

  it("offers no form without the permission, which it explains, or without on-call in the plan", async () => {
    nothing();
    const { unmount } = tabs({ canManage: false });
    expect(await screen.findByText("An organization owner or admin can set up on-call.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Set up on-call" })).toBeNull();
    unmount();
    tabs({ paging: false });
    await screen.findByText(intro);
    expect(screen.queryByRole("button", { name: "Set up on-call" })).toBeNull();
  });

  it("never replaces what exists: a schedule or a policy keeps the normal page, also from the dashboard", async () => {
    mockSearch = "setup=1";
    const { unmount } = tabs();
    expect(await screen.findByRole("link", { name: "Primary" })).toBeInTheDocument();
    expect(screen.queryByText("Schedule made")).toBeNull();
    unmount();
    replies["/api/on-call/policies"] = { ...(replies["/api/on-call/policies"] as object), policies: [] };
    tabs();
    expect(await screen.findByRole("link", { name: "Set up a policy" })).toBeInTheDocument();
    expect(screen.queryByText(intro)).toBeNull();
  });

  it.each([["repeats", { repeatCount: 1 }], ["waits longer the second time", { steps: [onCall, { ...onCall, next: true as const, waitMinutes: 30 }] }]])("shows the normal page for a policy that %s", async (_, over) => {
    mockSearch = "setup=1";
    replies["/api/on-call/policies"] = { ...(replies["/api/on-call/policies"] as object), policies: [{ ...made, ...over }] };
    tabs();
    expect(await screen.findByRole("link", { name: "Primary" })).toBeInTheDocument();
    expect(screen.queryByText("Schedule made")).toBeNull();
  });

  it("sends the test page, then says who is on call and who is paged after them", async () => {
    mockSearch = "setup=1";
    replies["/api/on-call/policies"] = { ...(replies["/api/on-call/policies"] as object), policies: [made] };
    replies["/api/on-call/schedules"] = { schedules: [{ ...schedule, noPhone: [me] }] };
    replies["POST /api/on-call/policies/pol-1/test"] = { people: [me] };
    tabs();
    expect(await screen.findByText("You and Sam take turns, one week each.")).toBeInTheDocument();
    expect(screen.getByText("Used for all of Storefront.")).toBeInTheDocument();
    expect(screen.getByText("Only email can reach you so far")).toBeInTheDocument();
    expect(screen.getByText(/An email may not wake you at night\./)).toHaveTextContent("The Supercheck phone app, which rings for a page, is not in the app stores yet.");
    expect(sent("POST")).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: /^Send test page/ }));
    expect(await screen.findByRole("heading", { name: "You are on call" })).toBeInTheDocument();
    expect(sent("POST")).toEqual([{ url: "/api/on-call/policies/pol-1/test", body: undefined }]);
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual(expect.arrayContaining(["At onceWhoever is on call", "After 5 minThe next person in turn", "After 5 min moreEvery project admin"]));
    expect(screen.getByRole("link", { name: "Back to next steps" })).toHaveAttribute("href", "/");
    // The page is only queued when the answer comes back.
    expect(screen.queryByText(/Test sent/)).toBeNull();
    expect(screen.getByText("Test page on its way")).toBeInTheDocument();
    expect(screen.getByText(/The test should arrive within a minute\./)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "page log" })).toHaveAttribute("href", "/on-call?tab=log");
  });
});

describe("confirm delete", () => {
  it("keeps everything when kept, and runs the action on confirm", () => {
    const onClose = jest.fn();
    const onConfirm = jest.fn();
    const { unmount } = show(<ConfirmDelete title="Delete “Primary”?" description="Pages already in progress finish." action="Delete policy" onClose={onClose} onConfirm={onConfirm} />);
    expect(screen.getByRole("alertdialog")).toHaveTextContent("Delete “Primary”?");
    expect(screen.getByRole("alertdialog")).toHaveTextContent("Pages already in progress finish.");
    fireEvent.click(screen.getByRole("button", { name: "Keep it" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    unmount();
    show(<ConfirmDelete title="Delete “Primary”?" description="x" action="Delete policy" onClose={jest.fn()} onConfirm={onConfirm} />);
    fireEvent.click(screen.getByRole("button", { name: "Delete policy" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

describe("escalation policies panel", () => {
  it("creates a policy from the empty state once it has a name and someone to page", async () => {
    replies["/api/on-call/policies"] = { policies: [], severities: ["sev1"], defaultSeverities: ["sev1", "sev2"], usesDefault: false };
    replies["POST /api/on-call/policies"] = { policy: { ...policy, id: "pol-9" } };
    show(<PoliciesPanel canConfigure canManage header={(action) => <div>{action}</div>} />);
    expect(await screen.findByText("No escalation policy yet")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "New policy" }));
    expect(await screen.findByText("New escalation policy")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create policy" })).toBeDisabled();
    expect(screen.getByText("Add a name.")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Primary" } });
    expect(screen.getByText("Pick who each step pages.")).toBeInTheDocument();
    await pick("Who step 1 pages", "Sam");
    expect(screen.getByRole("button", { name: "Create policy" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Create policy" }));
    await waitFor(() => expect(sent("POST")).toEqual([{ url: "/api/on-call/policies", body: { name: "Primary", steps: [{ targetType: "user", targetId: "sam", waitMinutes: 5 }], repeatCount: 1, askAgainMinutes: 60, callUnanswered: false, wholeProject: true, serviceIds: [] } }]));
  });

  it("runs a policy's menu actions: test page, edit, and delete", async () => {
    replies["/api/on-call/policies/pol-1/test"] = { people: [sam] };
    replies["DELETE /api/on-call/policies/pol-1"] = { success: true };
    show(<PoliciesPanel canConfigure canManage header={() => null} />);
    expect(await screen.findByText("Production")).toBeInTheDocument();
    expect(screen.getAllByText("Whole project").length).toBeGreaterThan(0);
    const openMenu = () => fireEvent.keyDown(screen.getByRole("button", { name: "Actions for Production" }), { key: "Enter" });

    openMenu();
    expect(await screen.findByRole("menuitem", { name: "Edit" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /^Send test page/ })).toBeNull();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.click(await screen.findByRole("button", { name: /^Send test page/ }));
    await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith("Test page on its way to Sam"));
    expect(sent("POST")).toEqual([{ url: "/api/on-call/policies/pol-1/test", body: undefined }]);

    openMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
    expect(await screen.findByText("Edit escalation policy")).toBeInTheDocument();
    expect(screen.getByDisplayValue("Production")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByText("Edit escalation policy")).toBeNull());

    openMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("New incidents of this project no longer page anyone through it. Pages already in progress finish.");
    fireEvent.click(screen.getByRole("button", { name: "Delete policy" }));
    await waitFor(() => expect(sent("DELETE")).toEqual([{ url: "/api/on-call/policies/pol-1", body: undefined }]));
  });

  it("removes a paged severity and keeps the controls read-only for viewers", async () => {
    replies["/api/on-call/policies"] = { policies: [policy], severities: ["sev1", "sev2"], defaultSeverities: ["sev1", "sev2"], usesDefault: false };
    replies["PUT /api/on-call/settings"] = { success: true };
    const { unmount } = show(<PoliciesPanel canConfigure canManage header={() => null} />);
    fireEvent.click(await screen.findByRole("checkbox", { name: "SEV2" }));
    await waitFor(() => expect(sent("PUT")).toEqual([{ url: "/api/on-call/settings", body: { severities: ["sev1"] } }]));
    unmount();

    show(<PoliciesPanel canConfigure={false} canManage={false} header={() => null} />);
    expect(await screen.findByText("Production")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New policy" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Actions for Production" })).toBeNull();
    expect(screen.getByRole("checkbox", { name: "SEV1" })).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: "SEV2" })).toBeDisabled();
  });

  it("says a policy is not used and warns only about pages in progress when deleting it", async () => {
    replies["/api/on-call/policies"] = { policies: [{ ...policy, wholeProject: false }], severities: ["sev1"], defaultSeverities: ["sev1", "sev2"], usesDefault: false };
    show(<PoliciesPanel canConfigure canManage header={() => null} />);
    expect(await screen.findByText("Production")).toBeInTheDocument();
    expect(screen.getAllByText("Not used").length).toBeGreaterThan(0);
    fireEvent.keyDown(screen.getByRole("button", { name: "Actions for Production" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("Pages already in progress finish.");
    expect(screen.queryByText(/New incidents of/)).toBeNull();
  });
});

describe("steps of a policy", () => {
  const steps = (over: Partial<Policy> = {}) => {
    const { unmount } = show(<PolicySteps policy={{ ...policy, ...over }} />);
    const text = within(screen.getByRole("list", { name: "Steps of Production" })).getAllByRole("listitem").map((step) => step.textContent);
    unmount();
    return text;
  };
  it("names each step with the wait before it, the repeats and the project admins", () => {
    expect(steps()).toEqual(["At oncePrimary", "After 5 minSam", "After 10 minRepeat once", "After 10 minProject admins"]);
    expect(steps({ repeatCount: 0 })).toEqual(["At oncePrimary", "After 5 minSam", "After 10 minProject admins"]);
    expect(steps({ repeatCount: 3 })).toContain("After 10 minRepeat 3 times");
    expect(steps({ repeatCount: 0, onePersonRounds: 10 })).toContain("After 10 minRepeat, up to 10 rounds in all");
  });
  it("names the next person in turn, and someone who was removed", () => {
    expect(steps({ steps: [policy.steps[0]!, { ...policy.steps[0]!, next: true }, { ...policy.steps[1]!, targetName: null }] })).toEqual(expect.arrayContaining(["After 5 minNext person in Primary", "After 5 minSomeone removed"]));
  });
});

describe("page log details", () => {
  const stats = (over: Record<string, unknown> = {}) => ({ acknowledged: 0, medianAcknowledgeMinutes: null, people: [], ...over });

  it("shows each status, why it was sent, how, and who it reached", async () => {
    replies["/api/on-call/pages?limit=200"] = {
      pages: [
        page({ id: "d-1", status: "pending", kind: "fallback", method: "email", person: null, channel: null, incident: null, step: null, sentAt: null }),
        page({ id: "d-2", status: "cancelled", kind: "shift", method: "push", person: null, channel: { id: "c-1", name: "Ops chat" }, incident: null, step: null }),
        page({ id: "d-3", status: "nobody", kind: "upcoming", method: "chat", person: me, incident: null, step: null }),
        page({ id: "d-4", status: "unknown", kind: "test", method: "sms", person: sam, incident: null, step: null }),
        page({ id: "d-5", status: "sent", kind: "custom", method: "email", person: null, channel: { id: "c-1", name: "Ops chat" }, incident: null, step: null }),
      ],
      stats: stats(),
    };
    show(<PageLogPanel header={() => null} />);
    expect(await screen.findByText("Sending")).toBeInTheDocument();
    for (const text of ["Not needed", "Reached nobody", "unknown", "Project admins", "Shift start", "Shift coming up", "Test", "custom", "Phone", "sms", "Channel", "Nobody", "You", "Sam"]) {
      expect(screen.getByText(text)).toBeInTheDocument();
    }
    expect(screen.getAllByText("Ops chat")).toHaveLength(2);
    expect(metric("Time to acknowledge")).toHaveTextContent("-");
  });

  it("shows no method or old stop reason after reopening", () => {
    const marker = page({ status: "cancelled", step: null, method: null, person: null, sentAt: null });
    expect(methodText(marker)).toBe("-");
    expect(pagingText({ status: "stopped", position: 0, pagedNow: null, next: null, pages: [marker] }, Date.now())).toBe("Paging has stopped.");
  });

  it("explains a hold that ended paging in the log and on the incident", async () => {
    const reason = "Checks were paused or in maintenance for too long.";
    const pages = [page({ status: "cancelled", step: null, method: null, reason, person: null, sentAt: null })];
    replies["/api/on-call/pages?limit=200"] = { pages, stats: stats() };
    show(<PageLogPanel header={() => null} />);
    expect(await screen.findByText(reason)).toBeInTheDocument();
    expect(screen.getByText("Paging stopped")).toBeInTheDocument();
    expect(screen.queryByText("Email")).not.toBeInTheDocument();
    expect(pagingText({ status: "stopped", position: 0, pagedNow: null, next: null, pages }, Date.now())).toBe(`Paging stopped. ${reason}`);
  });

  it("formats quick acknowledgements and pages per person, and omits the breakdown without people", async () => {
    replies["/api/on-call/pages?limit=200"] = {
      pages: [page()],
      stats: stats({
        acknowledged: 4,
        medianAcknowledgeMinutes: 0.4,
        people: [{ id: "me", name: "Maya", pages: 3, nightPages: 0 }, { id: "sam", name: "Sam", pages: 5, nightPages: 2 }],
      }),
    };
    const { unmount } = show(<PageLogPanel header={() => null} />);
    expect(await screen.findByText("<1 min")).toBeInTheDocument();
    expect(screen.getByText("Pages per person: You 3, Sam 5 (2 at night)")).toBeInTheDocument();
    expect(metric("Acknowledged")).toHaveTextContent("4");
    expect(metric("Pages sent")).toHaveTextContent("8");
    expect(metric("At night")).toHaveTextContent("2");
    unmount();

    replies["/api/on-call/pages?limit=200"] = { pages: [page()], stats: stats({ medianAcknowledgeMinutes: 2.6 }) };
    show(<PageLogPanel header={() => null} />);
    expect(await screen.findByText("3 min")).toBeInTheDocument();
    expect(screen.queryByText(/Pages per person/)).toBeNull();
  });

  it("says there are no pages yet, and shows an error instead of an empty log", async () => {
    replies["/api/on-call/pages?limit=200"] = { pages: [], stats: stats() };
    const { unmount } = show(<PageLogPanel header={() => null} />);
    expect(await screen.findByText("No pages yet")).toBeInTheDocument();
    unmount();
    replies["/api/on-call/pages?limit=200"] = { error: "Nope" };
    show(<PageLogPanel header={() => null} />);
    expect(await screen.findByText("The page log could not be loaded")).toBeInTheDocument();
  });
});

describe("info icons", () => {
  const open = async (name: string) => {
    fireEvent.click(await screen.findByRole("button", { name }));
    return screen.findByRole("dialog", { name });
  };

  it("explains how the parts of on-call fit together, with a link to the docs", async () => {
    show(<OnCallTabs canConfigure canManage paging projectName="Storefront" />);
    const help = await open("About on-call");
    expect(help).toHaveTextContent("On-call decides who is woken when something breaks.");
    expect(within(help).getByRole("link", { name: "Learn more" })).toHaveAttribute("href", "https://supercheck.io/docs/app/investigate/on-call");
  });

  it("explains when the next step of a policy is paged", async () => {
    show(<PolicyForm policies={[]} onClose={jest.fn()} />);
    const help = await open("About steps");
    expect(help).toHaveTextContent("Step 1 is paged at once.");
    expect(help).toHaveTextContent("The next step is paged only if nobody acknowledges in the time you set.");
    expect(help).toHaveTextContent("If a step reaches nobody, the next one is paged right away.");
  });

  it("opens the paged severities help for someone who cannot configure", async () => {
    show(<PoliciesPanel canConfigure={false} canManage={false} header={() => null} />);
    const help = await open("About paged severities");
    expect(help).toHaveTextContent("Paged severities");
    expect(help).toHaveTextContent("An incident raised to a selected severity pages someone too.");
  });

  it("explains the numbers on the page log", async () => {
    replies["/api/on-call/pages?limit=200"] = { pages: [page()], stats: { acknowledged: 1, medianAcknowledgeMinutes: 4, people: [] } };
    show(<PageLogPanel header={() => null} />);
    expect(await open("About these numbers")).toHaveTextContent("Half of the acknowledged incidents were acknowledged faster than this.");
  });

  it("explains rotation and cover on a schedule page", async () => {
    replies["/api/on-call/schedules/sch-1"] = { schedule: { ...schedule, shifts: [] } };
    show(<ScheduleDetail id="sch-1" canManage />);
    expect(await open("About schedules")).toHaveTextContent("Rotation and cover");
  });
});

describe("PagingOffNotice", () => {
  it("says nobody is paged, and links only the owner to the plans", () => {
    const { rerender } = render(<PagingOffNotice isOwner />);
    expect(screen.getByRole("status")).toHaveTextContent("Paging is off.");
    expect(screen.getByRole("link", { name: "Choose Plus or Pro" })).toHaveAttribute("href", "/subscribe");
    rerender(<PagingOffNotice isOwner={false} />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Ask an organization owner to choose Plus or Pro.");
  });
});

describe("?new=1 on the schedules tab (Create menu, Cmd+K)", () => {
  const panel = (props: { canManage?: boolean; paging?: boolean } = {}) => show(<SchedulesPanel canConfigure canManage={props.canManage ?? true} paging={props.paging ?? true} header={(action) => <div>{action}</div>} />);

  beforeEach(() => { mockSearch = "tab=schedules&new=1"; });

  it("opens the new schedule form once and takes the request out of the address, before anything is typed", async () => {
    panel();
    expect(await screen.findByLabelText("Name")).toHaveValue("");
    expect(mockReplace).toHaveBeenCalledWith("/on-call?tab=schedules", { scroll: false });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByLabelText("Name")).not.toBeInTheDocument());
  });

  it.each([["without permission", { canManage: false }], ["without on-call in the plan", { paging: false }]])("opens nothing %s", async (_name, props) => {
    panel(props);
    await screen.findByText("Primary");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

describe("pictures", () => {
  const mine = { ...me, image: AVATAR_PRESETS[3]! };
  const sams = { ...sam, image: `/api/users/018f0000-0000-7000-8000-000000000001/avatar?v=${"a".repeat(32)}.png` };
  const withPictures: Schedule = { ...schedule, members: [mine, sams], onCallNow: { ...schedule.onCallNow!, person: mine }, next: { ...schedule.next!, person: sams } };
  const shown = () => [...document.querySelectorAll("img")].map((img) => img.getAttribute("src"));
  beforeEach(() => {
    // jsdom never loads images; this makes the avatar treat them as loaded.
    jest.spyOn(window.HTMLImageElement.prototype, "complete", "get").mockReturnValue(true);
    jest.spyOn(window.HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(1);
  });
  afterEach(() => jest.restoreAllMocks());

  it("are each person's own in the list of schedules", async () => {
    replies["/api/on-call/schedules"] = { schedules: [withPictures] };
    show(<SchedulesPanel paging canConfigure canManage header={() => null} />);
    await screen.findByText("Primary");
    expect(shown()).toEqual([mine.image, sams.image]);
  });

  it("are each person's own on the page of a schedule and in the order of its form", async () => {
    replies["/api/on-call/schedules/sch-1"] = { schedule: { ...withPictures, shifts: [withPictures.onCallNow, withPictures.next] } };
    const { unmount } = show(<ScheduleDetail id="sch-1" canManage={false} />);
    // Everybody else on this page is named without a picture.
    await waitFor(() => expect(shown()).toEqual([mine.image]));
    unmount();
    show(<ScheduleForm schedule={withPictures} onClose={jest.fn()} />);
    expect(shown()).toEqual([mine.image, sams.image]);
  });

  it("are each person's own on a picked day of the calendar", async () => {
    calendar = [{ person: sams, startsAt: new Date(Date.now() - 86_400_000).toISOString(), endsAt: new Date(Date.now() + 86_400_000 * 3).toISOString(), coverId: null, coveringFor: [] }];
    show(<ScheduleCalendar schedule={withPictures} canCover={false} currentUserId="me" />);
    await waitFor(() => expect(shown()).toEqual([sams.image]));
  });

  it("are each person's own in the page log", async () => {
    replies["/api/on-call/pages?limit=200"] = { pages: [page({ person: sams })], stats: { acknowledged: 0, medianAcknowledgeMinutes: null, people: [] } };
    show(<PageLogPanel header={() => null} />);
    await waitFor(() => expect(shown()).toEqual([sams.image]));
  });
});
