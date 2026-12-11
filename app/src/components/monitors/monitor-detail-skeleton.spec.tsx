import { render, screen } from "@testing-library/react";
import { MonitorDetailSkeleton } from "./monitor-detail-skeleton";

describe("MonitorDetailSkeleton", () => {
  it("shows the detail page's cards while the monitor loads", () => {
    render(<MonitorDetailSkeleton />);
    expect(screen.getByRole("status", { name: "Loading monitor" })).toBeInTheDocument();
    for (const title of ["Current", "Last 24 hours", "Availability Overview", "Response time", "Recent Check Results"]) {
      expect(screen.getByText(title)).toBeInTheDocument(); // hidden from screen readers, still drawn
    }
  });
});
