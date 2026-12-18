import { render, screen } from "@testing-library/react";
import { AnalyticsFilters } from "./analytics-filters";

const props = { jobs: [{ id: "j1", name: "Nightly" }], onJobChange: jest.fn(), period: 30, onPeriodChange: jest.fn() };

it("links the selected job to its page", () => {
  render(<AnalyticsFilters {...props} selectedJob="j1" />);
  expect(screen.getByRole("link", { name: /Open job/ })).toHaveAttribute("href", "/jobs/j1");
});

it("has no Open job link until a job is selected", () => {
  render(<AnalyticsFilters {...props} selectedJob={null} />);
  expect(screen.queryByRole("link", { name: /Open job/ })).toBeNull();
});
