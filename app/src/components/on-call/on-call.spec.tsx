import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { CoverDialog, localInputValue } from "./cover-dialog";
import { inMinutes, shiftRange } from "./format";
import { IncidentPagingCard, pagingText } from "./incident-paging-card";
import { PageLogPanel } from "./page-log-panel";
import { PoliciesPanel } from "./policies-panel";
import { PolicyForm } from "./policy-form";
import { ScheduleCalendar } from "./schedule-calendar";
import { ScheduleDetail } from "./schedule-detail";
import { ScheduleForm } from "./schedule-form";
import { SchedulesPanel } from "./schedules-panel";
import type { CalendarShift, Page, Paging, Policy, Schedule } from "@/hooks/use-on-call";

let mockOnCall = true;
jest.mock("@/components/shell-bootstrap", () => ({ useShellBootstrap: () => ({ onCall: mockOnCall }) }));
jest.mock("@/utils/auth-client", () => ({ useSession: () => ({ data: { user: { id: "me" } } }) }));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ projectId: "p-1" }), useOpenedProjectId: () => "p-1" }));
jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/actions/sre-services", () => ({ getSreServices: async () => ({ success: true, services: [{ id: "s-1", name: "Checkout", status: "active" }] }) }));
jest.mock("@/hooks/use-alerts", () => ({ useNotificationProviders: () => ({ providers: [{ id: "c-1", name: "Ops chat", isEnabled: true }] }) }));
const mockToast = { success: jest.fn(), error: jest.fn() };
jest.mock("sonner", () => ({ toast: { success: (...a: unknown[]) => mockToast.success(...a), error: (...a: unknown[]) => mockToast.error(...a) } }));

const me = { id: "me", name: "Maya" };
const sam = { id: "sam", name: "Sam" };
const schedule: Schedule = {
  id: "sch-1", name: "Primary", timezone: "Europe/Berlin", rotation: "weekly", handoffTime: "09:00", handoffWeekday: 1, members: [me, sam], covers: [], unavailable: [], noPhone: [],
  onCallNow: { person: me, startsAt: "2099-01-05T08:00:00.000Z", endsAt: "2099-01-12T08:00:00.000Z", cover: false },
  next: { person: sam, startsAt: "2099-01-12T08:00:00.000Z", endsAt: "2099-01-19T08:00:00.000Z", cover: false },
};
const policy: Policy = {
  id: "pol-1", name: "Production", repeatCount: 1, wholeProject: true, services: [],
  steps: [{ targetType: "schedule", targetId: "sch-1", waitMinutes: 5, targetName: "Primary" }, { targetType: "user", targetId: "sam", waitMinutes: 10, targetName: "Sam" }],
};
const page = (over: Partial<Page> = {}): Page => ({ id: "d-1", kind: "page", method: "email", status: "sent", at: "2026-01-01T09:00:00.000Z", sentAt: "2026-01-01T09:00:01.000Z", step: 1, person: sam, channel: null, incident: null, ...over });

let replies: Record<string, unknown>;
let calendar: CalendarShift[] | null = [];
const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
  if (url.includes("/calendar?")) return { ok: Boolean(calendar), status: calendar ? 200 : 500, json: async () => ({ shifts: calendar }) };
  const body = replies[`${init?.method ?? "GET"} ${url}`] ?? replies[url] ?? { success: true };
  const failed = Boolean((body as { error?: string }).error);
  return { ok: !failed, status: failed ? 409 : 200, json: async () => body };
});
const sent = (method: string) => fetchMock.mock.calls.filter(([, init]) => init?.method === method).map(([url, init]) => ({ url, body: init?.body ? JSON.parse(init.body as string) : undefined }));

beforeAll(() => {
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Element.prototype.scrollIntoView = jest.fn();
  Element.prototype.hasPointerCapture = jest.fn();
});
beforeEach(() => {
  jest.clearAllMocks();
  mockOnCall = true;
  calendar = [];
  global.fetch = fetchMock as never;
  replies = {
    "/api/on-call/schedules": { schedules: [schedule] },
    "/api/on-call/people": { people: [me, sam] },
    "/api/on-call/policies": { policies: [policy], severities: ["sev1", "sev2"] },
  };
});
const show = (ui: React.ReactNode) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);
const pick = async (label: string, option: string) => {
  fireEvent.keyDown(screen.getByRole("combobox", { name: label }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("option", { name: option }));
};

describe("schedules", () => {
  it("points to the policy step while nobody can be paged, only for people who can set it up", async () => {
    replies["/api/on-call/policies"] = { policies: [], severities: ["sev1"] };
    const { unmount } = show(<SchedulesPanel canConfigure header={(action) => <div>{action}</div>} />);
    expect(await screen.findByRole("link", { name: "Set up a policy" })).toHaveAttribute("href", "/on-call?tab=policies");
    unmount();
    show(<SchedulesPanel canConfigure={false} header={(action) => <div>{action}</div>} />);
    await screen.findByText("Primary");
    expect(screen.queryByRole("link", { name: "Set up a policy" })).not.toBeInTheDocument();
  });

  it("marks a schedule with someone who lost access, and says who on its page", async () => {
    const changed = { ...schedule, unavailable: [sam] };
    replies["/api/on-call/schedules"] = { schedules: [changed] };
    replies["/api/on-call/schedules/sch-1"] = { schedule: { ...changed, shifts: [] } };
    show(<SchedulesPanel canConfigure header={(action) => <div>{action}</div>} />);
    expect(await screen.findByText("Needs a change")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Set up a policy" })).not.toBeInTheDocument();
    show(<ScheduleDetail id="sch-1" canConfigure canCover />);
    expect(await screen.findByText(/Sam can no longer work on this project's incidents/)).toHaveTextContent("Edit the schedule to replace them.");
  });

  it("names who is on call, with You for the viewer, and hides creation without the permission", async () => {
    show(<SchedulesPanel canConfigure={false} header={(action) => <div>{action}</div>} />);
    expect(await screen.findByText("Primary")).toBeInTheDocument();
    expect(screen.getByText("You")).toBeInTheDocument();
    expect(screen.getByText("Sam")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New schedule" })).toBeNull();
  });

  it("shows the error with a retry instead of an empty list", async () => {
    replies["/api/on-call/schedules"] = { error: "Nope" };
    show(<SchedulesPanel canConfigure header={(action) => <div>{action}</div>} />);
    expect(await screen.findByText("Schedules could not be loaded")).toBeInTheDocument();
    expect(screen.queryByText("No on-call schedule yet")).toBeNull();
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

  it("sends people in the order shown", async () => {
    replies["PATCH /api/on-call/schedules/sch-1"] = { schedule };
    show(<ScheduleForm schedule={schedule} onClose={jest.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Move Sam up" }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(sent("PATCH")[0]?.body).toEqual({ memberIds: ["sam", "me"] }));
  });
});

it("dates both ends of a shift: a weekly one starts and ends on the same weekday", () => {
  expect(shiftRange({ startsAt: "2026-01-05T12:00:00Z", endsAt: "2026-01-12T12:00:00Z" })).toMatch(/\b5\b.* to .*\b12\b/);
});

describe("cover", () => {
  it("reads the times in the schedule's zone, not the browser's", async () => {
    show(<CoverDialog schedule={schedule} onClose={jest.fn()} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await pick("Who covers", "Sam");
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2099-07-01T09:00" } });
    fireEvent.change(screen.getByLabelText("Until"), { target: { value: "2099-07-02T09:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Add cover" }));
    await waitFor(() => expect(sent("POST")).toEqual([{ url: "/api/on-call/schedules/sch-1/covers", body: { userId: "sam", startsAt: "2099-07-01T07:00:00.000Z", endsAt: "2099-07-02T07:00:00.000Z" } }]));
  });

  it("prefills in the schedule's zone, midnight included", () => {
    expect(localInputValue(new Date("2026-01-05T08:00:00Z"), "Europe/Berlin")).toBe("2026-01-05T09:00");
    expect(localInputValue(new Date("2026-01-04T23:00:00Z"), "Europe/Berlin")).toBe("2026-01-05T00:00");
  });
});

describe("policy form", () => {
  const save = () => fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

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

  it("an added step must have a target before it can be saved", async () => {
    show(<PolicyForm policy={policy} policies={[policy]} onClose={jest.fn()} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/on-call/people", undefined));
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
    fireEvent.click(screen.getByRole("button", { name: "Send test page" }));
    await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith("Test page on its way to Sam"));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Changed" } });
    expect(screen.getByRole("button", { name: "Send test page" })).toBeDisabled();
  });
});

describe("paged severities", () => {
  it("adds one to the list, and never lets the last one go", async () => {
    replies["/api/on-call/policies"] = { policies: [policy], severities: ["sev1"] };
    show(<PoliciesPanel canConfigure header={() => null} />);
    expect(await screen.findByRole("checkbox", { name: "SEV1" })).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "SEV3" }));
    await waitFor(() => expect(sent("PUT")).toEqual([{ url: "/api/on-call/settings", body: { severities: ["sev1", "sev3"] } }]));
  });
});

describe("page log", () => {
  it("lists pages with their result and the numbers", async () => {
    replies["/api/on-call/pages?limit=200"] = {
      pages: [page({ incident: { id: "i-1", number: 12, title: "Checkout is down" } }), page({ id: "d-2", status: "failed", kind: "fallback", person: me })],
      stats: { acknowledged: 3, medianAcknowledgeMinutes: 4.4, people: [{ ...sam, pages: 5, nightPages: 2 }] },
    };
    show(<PageLogPanel header={() => null} />);
    expect(await screen.findByRole("link", { name: "#12 Checkout is down" })).toHaveAttribute("href", "/incidents/i-1");
    expect(screen.getByText("Failed")).toBeInTheDocument();
    expect(screen.getByText("4 min")).toBeInTheDocument();
    expect(screen.getByText("Pages per person: Sam 5 (2 at night)")).toBeInTheDocument();
  });
});

describe("incident paging", () => {
  const now = Date.now();
  const paging = (over: Partial<Paging> = {}): Paging => ({ status: "paging", position: 1, pagedNow: page(), next: { at: new Date(now + 4 * 60_000 + 5_000).toISOString(), type: "user", name: "Priya" } as Paging["next"], pages: [page()], ...over });
  const card = (props: Partial<Parameters<typeof IncidentPagingCard>[0]> = {}) => show(<IncidentPagingCard incidentId="i-1" needsSomeone canUpdate {...props} />);
  const answer = (value: Paging | null) => { replies["/api/sre/incidents/i-1/paging"] = { paging: value }; };

  it("asks for nothing while the beta is off", () => {
    mockOnCall = false;
    card();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId("incident-paging")).toBeNull();
  });

  it("escalates from the step on screen", async () => {
    answer(paging());
    card();
    expect(await screen.findByText(/^Paging Sam\. Priya in \d min\.$/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Escalate now" }));
    await waitFor(() => expect(sent("POST")).toEqual([{ url: "/api/sre/incidents/i-1/paging", body: { action: "escalate", position: 1 } }]));
  });

  it("once acknowledged keeps the pages but offers no action, even before the run has ended", async () => {
    answer(paging());
    card({ needsSomeone: false });
    expect(within(await screen.findByTestId("incident-paging")).getByText("Sam")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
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

  it("says so when the next step is due, and when every step was tried", () => {
    expect(pagingText(paging({ next: { at: new Date(now - 1).toISOString(), type: "admins", name: null } as Paging["next"] }), now)).toBe("Paging Sam. Project admins now.");
    expect(pagingText(paging({ status: "exhausted", next: null }), now)).toBe("Every step was tried and nobody acknowledged.");
    expect(inMinutes(new Date(now + 1_000).toISOString(), now)).toBe("in 1 min");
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
    await waitFor(() => expect(sent("DELETE")).toEqual([{ url: "/api/on-call/schedules/sch-1/covers/c-9", body: undefined }]));
    move("ArrowRight");
    await waitFor(() => expect(document.activeElement).toHaveAccessibleName(/, Nobody$/));
    move("Home");
    expect(document.activeElement).toHaveAccessibleName(/, Nobody$/);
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
