import { render, screen } from "@testing-library/react";

import { FlakyRateCell } from "./flaky-rate-cell";

describe("FlakyRateCell", () => {
  it("says there is no data when no run recorded the test", () => {
    render(<FlakyRateCell runs={0} flakyRuns={0} />);
    expect(screen.getByText("No data")).toBeInTheDocument();
  });

  it("says unavailable when the stats query failed", () => {
    render(<FlakyRateCell runs={null} flakyRuns={0} />);
    expect(screen.getByText("Unavailable")).toBeInTheDocument();
  });

  it("shows counts, not a rate, below the minimum sample", () => {
    render(<FlakyRateCell runs={4} flakyRuns={2} />);
    expect(screen.getByText("2/4 runs")).toBeInTheDocument();
    expect(screen.queryByText("50%")).not.toBeInTheDocument();
  });

  it("shows the rounded rate with the warning tone from 10%", () => {
    render(<FlakyRateCell runs={8} flakyRuns={1} />);
    const cell = screen.getByText("13%");
    expect(cell).toHaveClass("text-warning");
    expect(cell).toHaveAttribute("title", "1 of 8 runs passed only after a retry");
  });

  it("keeps a low rate muted", () => {
    render(<FlakyRateCell runs={20} flakyRuns={1} />);
    expect(screen.getByText("5%")).not.toHaveClass("text-warning");
  });
});
