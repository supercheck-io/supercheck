import { fireEvent, render, screen } from "@testing-library/react";

import { FlakyRateCell, FlakyRateInfo } from "./flaky-rate-cell";

describe("FlakyRateCell", () => {
  it("shows a dash with the reason when no run recorded the test", () => {
    render(<FlakyRateCell runs={0} flakyRuns={0} />);
    expect(screen.getByText("No job runs in the last 30 days")).toBeInTheDocument();
  });

  it("shows a dash when the stats query failed", () => {
    render(<FlakyRateCell runs={null} flakyRuns={0} />);
    expect(screen.getByText("Flaky rate could not be loaded")).toBeInTheDocument();
  });

  it("does not track performance tests", () => {
    render(<FlakyRateCell runs={0} flakyRuns={0} type="performance" />);
    expect(screen.getByText("Not tracked for performance tests")).toBeInTheDocument();
  });

  it("shows the same rate-of-runs format below the minimum sample, muted and never warning", () => {
    render(<FlakyRateCell runs={4} flakyRuns={2} />);
    const rate = screen.getByText("50%");
    expect(rate).toHaveClass("text-muted-foreground");
    expect(rate).not.toHaveClass("text-warning");
    expect(rate.parentElement).toHaveTextContent("50% of 4 runs");
    expect(rate.parentElement).toHaveAttribute(
      "title",
      "2 of 4 runs passed only after a retry; too few runs for a reliable rate (5 or more)",
    );
  });

  it("shows the rounded rate with the warning tone from 10%", () => {
    render(<FlakyRateCell runs={8} flakyRuns={1} />);
    const rate = screen.getByText("13%");
    expect(rate).toHaveClass("text-warning");
    expect(rate.parentElement).toHaveTextContent("13% of 8 runs");
    expect(rate.parentElement).toHaveAttribute("title", "1 of 8 runs passed only after a retry");
  });

  it("keeps a low rate in the normal tone", () => {
    render(<FlakyRateCell runs={20} flakyRuns={1} />);
    const rate = screen.getByText("5%");
    expect(rate).not.toHaveClass("text-warning");
    expect(rate).toHaveClass("text-foreground");
  });

  it("uses the singular for one run", () => {
    render(<FlakyRateCell runs={1} flakyRuns={0} />);
    expect(screen.getByText("0%").parentElement).toHaveTextContent("0% of 1 run");
  });

  it("explains the rate behind a labelled info icon", () => {
    render(<FlakyRateInfo />);
    fireEvent.click(screen.getByRole("button", { name: "About the flaky rate" }));
    expect(screen.getByText("Flaky rate (30 days)")).toBeInTheDocument();
    expect(screen.getByText(/Shown muted below 5 runs/)).toBeInTheDocument();
    expect(screen.getByText(/Amber from 10%/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Learn more" })).toHaveAttribute(
      "href",
      "https://supercheck.io/docs/app/automate/tests#flaky-rate",
    );
  });
});
