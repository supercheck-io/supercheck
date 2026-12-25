import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: jest.fn().mockResolvedValue(undefined) }) }));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ projectId: "p1" }) }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("@/components/sre/sre-message-content", () => ({ SreMessageContent: ({ content }: { content: string }) => <>{content}</> }));
const generate = jest.fn();
const save = jest.fn();
jest.mock("@/actions/sre-postmortem", () => ({
  generateSrePostmortem: (...a: unknown[]) => generate(...a),
  saveSrePostmortem: (...a: unknown[]) => save(...a),
}));

import { PostmortemCard } from "./postmortem-card";

const base = { incidentId: "i1", incidentNumber: 9, title: "Checkout latency" };
const stored = {
  sections: { summary: "S", impact: "I", timeline: "T", root_cause: "R", contributing_factors: "C", follow_ups: "- Add canary\n- Alert on p95" },
};

beforeEach(() => {
  jest.clearAllMocks();
  generate.mockResolvedValue({ success: true, source: "template", postmortem: stored });
  save.mockResolvedValue({ success: true, postmortem: stored });
  URL.createObjectURL = jest.fn(() => "blob:x");
  URL.revokeObjectURL = jest.fn();
});

const openEditor = () => fireEvent.click(screen.getByRole("button", { name: "Edit" }));

describe("PostmortemCard", () => {
  it("offers generation when empty and shows the draft as a document", async () => {
    render(<PostmortemCard {...base} postmortem={null} canEdit />);
    expect(screen.getByText("No post-mortem yet")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Generate post-mortem draft" }));
    await waitFor(() => expect(generate).toHaveBeenCalledWith({ incidentId: "i1", expectedUpdatedAt: null }));
    expect(await screen.findByRole("region", { name: "Root cause" })).toHaveTextContent("R");
    expect(screen.getByRole("region", { name: /Follow-ups/ })).toHaveTextContent("Alert on p95");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Regenerate draft" })).toBeInTheDocument();
  });

  it("shows a draft-shaped timeline as a rail of moments", () => {
    const timeline = "- 6 Oct 2026, 14:58 UTC: Incident created from alert\n- 6 Oct 2026, 16:04 UTC: Resolved: Job passes again";
    render(<PostmortemCard {...base} postmortem={{ sections: { ...stored.sections, timeline } }} canEdit />);
    const timelineEl = screen.getByTestId("postmortem-timeline");
    const items = screen.getAllByRole("listitem").filter((item) => timelineEl.contains(item));
    expect(items).toHaveLength(2);
    expect(items[1]).toHaveTextContent("Resolved");
    expect(items[1]).toHaveTextContent("Job passes again");
    expect(items[1]).toHaveTextContent("16:04");
    // One heading for the day, and the times are stated as UTC once.
    expect(screen.getAllByRole("heading", { level: 4, name: "6 Oct 2026" })).toHaveLength(1);
    expect(timelineEl).toHaveTextContent("All times in UTC.");
  });

  it("groups an ISO-timestamp timeline by day", () => {
    const timeline = "- 2026-10-26T23:49:24Z \u2014 Incident created from alert history.\n- 2026-11-06T09:31:15Z \u2014 Incident resolved.";
    render(<PostmortemCard {...base} postmortem={{ sections: { ...stored.sections, timeline } }} canEdit />);
    expect(screen.getAllByRole("heading", { level: 4 }).map((h) => h.textContent)).toEqual(["26 Oct 2026", "6 Nov 2026"]);
    expect(screen.getByText("23:49")).toBeInTheDocument();
  });

  it("shows a hand-written timeline as written", () => {
    render(<PostmortemCard {...base} postmortem={{ sections: { ...stored.sections, timeline: "Around noon the deploy went out." } }} canEdit />);
    expect(screen.queryByTestId("postmortem-timeline")).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Timeline" })).toHaveTextContent("Around noon the deploy went out.");
  });

  it("marks empty sections instead of showing placeholder text", () => {
    render(<PostmortemCard {...base} postmortem={{ sections: { ...stored.sections, impact: "", follow_ups: "" } }} canEdit />);
    expect(screen.getByRole("region", { name: "Impact" })).toHaveTextContent("Not written yet.");
    expect(screen.getByRole("region", { name: /Follow-ups/ })).toHaveTextContent("Not written yet.");
  });

  it("shows when the draft was generated and last saved", () => {
    const generatedAt = new Date(Date.now() - 2 * 3600_000).toISOString();
    render(
      <PostmortemCard {...base} postmortem={{ ...stored, generatedAt, updatedAt: new Date(Date.now() - 5 * 60_000).toISOString() }} canEdit />,
    );
    expect(screen.getByText(/Draft generated .*ago · Saved .*ago/)).toBeInTheDocument();
  });

  it("asks before replacing an existing draft and only regenerates on confirm", async () => {
    render(<PostmortemCard {...base} postmortem={stored} canEdit />);
    fireEvent.click(screen.getByRole("button", { name: "Regenerate draft" }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("Your edits will be lost.");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(generate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Regenerate draft" }));
    fireEvent.click(await screen.findByRole("button", { name: "Replace draft" }));
    await waitFor(() => expect(generate).toHaveBeenCalledWith({ incidentId: "i1", expectedUpdatedAt: null }));
  });

  it("sends the version it shows when regenerating and offers a reload when that draft is stale", async () => {
    generate.mockResolvedValue({ success: false, stale: true, error: "changed by someone else. Reload" });
    const { toast } = jest.requireMock("sonner");
    render(<PostmortemCard {...base} postmortem={{ ...stored, updatedAt: "2026-12-01T10:00:00.000Z" }} canEdit />);
    fireEvent.click(screen.getByRole("button", { name: "Regenerate draft" }));
    fireEvent.click(await screen.findByRole("button", { name: "Replace draft" }));
    await waitFor(() => expect(generate).toHaveBeenCalledWith({ incidentId: "i1", expectedUpdatedAt: "2026-12-01T10:00:00.000Z" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("changed by someone else. Reload", expect.objectContaining({ action: expect.objectContaining({ label: "Reload" }) })));
  });

  it("saves edits with follow-ups serialized as a bullet list, then returns to the document", async () => {
    save.mockResolvedValue({ success: true, postmortem: { sections: { ...stored.sections, summary: "New summary" } } });
    render(<PostmortemCard {...base} postmortem={stored} canEdit />);
    openEditor();
    fireEvent.change(screen.getByLabelText("Summary"), { target: { value: "New summary" } });
    fireEvent.click(screen.getByRole("button", { name: "Remove follow-up 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Add follow-up" }));
    fireEvent.change(screen.getByLabelText("Follow-up 2"), { target: { value: "Write runbook" } });
    fireEvent.click(screen.getByRole("button", { name: "Save post-mortem" }));
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0][0]).toEqual({
      incidentId: "i1",
      // A stored post-mortem without a token (legacy) sends null, so the guard still applies.
      expectedUpdatedAt: null,
      sections: expect.objectContaining({ summary: "New summary", follow_ups: "- Alert on p95\n- Write runbook" }),
    });
    expect(await screen.findByRole("region", { name: "Summary" })).toHaveTextContent("New summary");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("keeps the editor open when saving fails", async () => {
    save.mockResolvedValue({ success: false, error: "Each section must be 4000 characters or fewer" });
    const { toast } = jest.requireMock("sonner");
    render(<PostmortemCard {...base} postmortem={stored} canEdit />);
    openEditor();
    fireEvent.click(screen.getByRole("button", { name: "Save post-mortem" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Each section must be 4000 characters or fewer"));
    expect(screen.getByLabelText("Summary")).toBeInTheDocument();
  });

  it("sends the version it started from and tells the editor to reload when the save is stale", async () => {
    save.mockResolvedValue({ success: false, stale: true, error: "changed by someone else. Reload" });
    const { toast } = jest.requireMock("sonner");
    render(<PostmortemCard {...base} postmortem={{ ...stored, updatedAt: "2026-12-01T10:00:00.000Z" }} canEdit />);
    openEditor();
    fireEvent.click(screen.getByRole("button", { name: "Save post-mortem" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("changed by someone else. Reload", expect.objectContaining({ action: expect.objectContaining({ label: "Reload" }) })));
    expect(save.mock.calls[0][0]).toEqual(expect.objectContaining({ expectedUpdatedAt: "2026-12-01T10:00:00.000Z" }));
    expect(screen.getByLabelText("Summary")).toBeInTheDocument();
    // Reload drops the edit.
    act(() => toast.error.mock.calls[0][1].action.onClick());
    await waitFor(() => expect(screen.queryByRole("textbox")).not.toBeInTheDocument());
  });

  it("Reload adopts a newer version that arrived while editing", async () => {
    save.mockResolvedValue({ success: false, stale: true, error: "changed by someone else. Reload" });
    const { toast } = jest.requireMock("sonner");
    const v1 = { ...stored, updatedAt: "2026-11-01T10:00:00.000Z" };
    const v2 = { sections: { ...stored.sections, summary: "From elsewhere" }, updatedAt: "2026-11-01T11:00:00.000Z" };
    const view = render(<PostmortemCard {...base} postmortem={v1} canEdit />);
    openEditor();
    // The newer version is already in the props (counted as seen) when the save is refused.
    view.rerender(<PostmortemCard {...base} postmortem={v2} canEdit />);
    fireEvent.click(screen.getByRole("button", { name: "Save post-mortem" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    act(() => toast.error.mock.calls[0][1].action.onClick());
    expect(await screen.findByRole("region", { name: "Summary" })).toHaveTextContent("From elsewhere");
    openEditor();
    expect(screen.getByLabelText("Summary")).toHaveValue("From elsewhere");
    fireEvent.click(screen.getByRole("button", { name: "Save post-mortem" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1][0]).toEqual(expect.objectContaining({ expectedUpdatedAt: v2.updatedAt }));
  });

  it("shows stored follow-ups in full, not the editor's one-line list", () => {
    const long = `Rotate the keys ${"and verify ".repeat(40)}done`;
    render(<PostmortemCard {...base} postmortem={{ sections: { ...stored.sections, follow_ups: `1. ${long}` } }} canEdit />);
    expect(screen.getByRole("region", { name: /Follow-ups/ })).toHaveTextContent(`1. ${long}`);
  });

  it("moves focus into the editor and back to the heading", () => {
    render(<PostmortemCard {...base} postmortem={stored} canEdit />);
    openEditor();
    expect(screen.getByLabelText("Summary")).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("heading", { name: "Post-mortem" })).toHaveFocus();
  });

  it("restores the stored text on Cancel after a failed save", async () => {
    save.mockResolvedValue({ success: false, error: "nope" });
    const { toast } = jest.requireMock("sonner");
    render(<PostmortemCard {...base} postmortem={stored} canEdit />);
    openEditor();
    fireEvent.change(screen.getByLabelText("Summary"), { target: { value: "Unsaved" } });
    fireEvent.click(screen.getByRole("button", { name: "Save post-mortem" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("nope"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("region", { name: "Summary" })).toHaveTextContent(/^SummaryS$/);
  });

  it("follows a newer stored version, but not while editing", () => {
    const v1 = { ...stored, updatedAt: "2026-11-01T10:00:00.000Z" };
    const v2 = { sections: { ...stored.sections, summary: "From elsewhere" }, updatedAt: "2026-11-01T11:00:00.000Z" };
    const view = render(<PostmortemCard {...base} postmortem={v1} canEdit />);
    view.rerender(<PostmortemCard {...base} postmortem={v2} canEdit />);
    expect(screen.getByRole("region", { name: "Summary" })).toHaveTextContent("From elsewhere");
    openEditor();
    fireEvent.change(screen.getByLabelText("Summary"), { target: { value: "Mine" } });
    view.rerender(<PostmortemCard {...base} postmortem={{ ...v2, updatedAt: "2026-11-01T12:00:00.000Z" }} canEdit />);
    expect(screen.getByLabelText("Summary")).toHaveValue("Mine");
  });

  it("keeps a long stored follow-up whole when another section is saved", async () => {
    const long = `Rotate ${"keys ".repeat(80)}now`;
    render(<PostmortemCard {...base} postmortem={{ sections: { ...stored.sections, follow_ups: `- ${long}` } }} canEdit />);
    openEditor();
    fireEvent.change(screen.getByLabelText("Summary"), { target: { value: "New" } });
    fireEvent.click(screen.getByRole("button", { name: "Save post-mortem" }));
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0][0].sections.follow_ups).toBe(`- ${long}`);
  });

  it("locks the fields while a save is in flight", async () => {
    let finish: (value: unknown) => void = () => undefined;
    save.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    render(<PostmortemCard {...base} postmortem={stored} canEdit />);
    openEditor();
    fireEvent.click(screen.getByRole("button", { name: "Save post-mortem" }));
    await waitFor(() => expect(screen.getByLabelText("Summary")).toBeDisabled());
    finish({ success: false, error: "x" });
    await waitFor(() => expect(screen.getByLabelText("Summary")).toBeEnabled());
  });

  it("moves focus to the document heading after the first draft", async () => {
    render(<PostmortemCard {...base} postmortem={null} canEdit />);
    fireEvent.click(screen.getByRole("button", { name: "Generate post-mortem draft" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Post-mortem" })).toHaveFocus());
  });

  it("discards unsaved edits on Cancel", () => {
    render(<PostmortemCard {...base} postmortem={stored} canEdit />);
    openEditor();
    fireEvent.change(screen.getByLabelText("Summary"), { target: { value: "Scratch" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByRole("region", { name: "Summary" })).toHaveTextContent(/^SummaryS$/);
    openEditor();
    expect(screen.getByLabelText("Summary")).toHaveValue("S");
  });

  it("exports Markdown", () => {
    const click = jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    render(<PostmortemCard {...base} postmortem={stored} canEdit={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Export Markdown" }));
    expect(click).toHaveBeenCalled();
    expect(URL.createObjectURL).toHaveBeenCalledWith(expect.any(Blob));
    click.mockRestore();
  });

  it("is read-only for viewers and hides generation and editing", () => {
    render(<PostmortemCard {...base} postmortem={stored} canEdit={false} />);
    expect(screen.getByRole("region", { name: "Summary" })).toHaveTextContent("S");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Regenerate|Generate|Edit|Save post-mortem/ })).not.toBeInTheDocument();
  });

  it("tells viewers when nothing has been written", () => {
    render(<PostmortemCard {...base} postmortem={null} canEdit={false} />);
    expect(screen.getByText("No post-mortem has been written for this incident.")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("shows an error toast when generation is refused", async () => {
    generate.mockResolvedValue({ success: false, error: "Too many drafts in a short time. Try again later." });
    const { toast } = jest.requireMock("sonner");
    render(<PostmortemCard {...base} postmortem={null} canEdit />);
    fireEvent.click(screen.getByRole("button", { name: "Generate post-mortem draft" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Too many drafts in a short time. Try again later."));
    expect(screen.getByText("No post-mortem yet")).toBeInTheDocument();
  });
});

describe("PostmortemCard with unsaved edits", () => {
  it("asks before a link leaves the page only once the text changed", async () => {
    render(<><a href="/elsewhere">Elsewhere</a><PostmortemCard {...base} postmortem={stored} canEdit /></>);
    openEditor();
    fireEvent.click(screen.getByText("Elsewhere"));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

    fireEvent.change(document.getElementById("postmortem-summary")!, { target: { value: "Rewritten" } });
    fireEvent.click(screen.getByText("Elsewhere"));
    expect(await screen.findByRole("alertdialog", { name: "Leave without saving?" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Leave page" }));
    expect(mockPush).toHaveBeenCalledWith("/elsewhere");
  });
});
