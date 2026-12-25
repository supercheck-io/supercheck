import { fireEvent, render, screen } from "@testing-library/react";
import { GuidanceModal } from "./guidance-modal";

const guidance = "**What to check**\n• The login page is reachable\n🔐 Credentials\nThe **password** may have changed.";

describe("GuidanceModal", () => {
  it("is a dialog that Escape and the button close, with the guidance's headings, bullets and bold text", () => {
    const onClose = jest.fn();
    render(<GuidanceModal isVisible guidance={guidance} onClose={onClose} />);
    const dialog = screen.getByRole("dialog", { name: "Manual review required" });
    expect(screen.getByRole("heading", { name: "What to check" })).toBeInTheDocument();
    expect(screen.getByRole("listitem")).toHaveTextContent("The login page is reachable");
    expect(screen.getByText("password").tagName).toBe("STRONG");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]!);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("renders nothing while hidden", () => {
    render(<GuidanceModal isVisible={false} guidance={guidance} onClose={jest.fn()} />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
