import { render, screen } from "@testing-library/react";
import { useExecutions } from "@/hooks/use-executions";
import { useMediaQuery } from "@/hooks/use-media-query";
import { ParallelThreads } from "./parallel-threads";

jest.mock("@/hooks/use-media-query", () => ({ useMediaQuery: jest.fn() }));
jest.mock("@/hooks/use-executions", () => ({ useExecutions: jest.fn() }));
jest.mock("./executions/executions-dialog", () => ({ ExecutionsDialog: () => null }));

describe("ParallelThreads", () => {
  beforeEach(() => jest.clearAllMocks());

  it("does not start the live executions feed below the xl breakpoint", () => {
    jest.mocked(useMediaQuery).mockReturnValue(false);
    render(<ParallelThreads />);
    expect(useMediaQuery).toHaveBeenCalledWith("(min-width: 1280px)");
    expect(useExecutions).not.toHaveBeenCalled();
  });

  it("renders nothing while idle or loading", () => {
    jest.mocked(useMediaQuery).mockReturnValue(true);
    jest.mocked(useExecutions).mockReturnValue({
      runningCount: 0, queuedCount: 0, runningCapacity: 4, queuedCapacity: 10, loading: false,
    } as ReturnType<typeof useExecutions>);
    const { container, rerender } = render(<ParallelThreads />);
    expect(container).toBeEmptyDOMElement();
    jest.mocked(useExecutions).mockReturnValue({
      runningCount: 2, queuedCount: 0, runningCapacity: 4, queuedCapacity: 10, loading: true,
    } as ReturnType<typeof useExecutions>);
    rerender(<ParallelThreads />);
    expect(container).toBeEmptyDOMElement();
  });

  it("turns amber when every slot is busy and runs wait", () => {
    jest.mocked(useMediaQuery).mockReturnValue(true);
    jest.mocked(useExecutions).mockReturnValue({
      runningCount: 4, queuedCount: 1, runningCapacity: 4, queuedCapacity: 10, loading: false,
    } as ReturnType<typeof useExecutions>);
    render(<ParallelThreads />);
    const indicator = screen.getByRole("button", { name: /4 of 4 running, 1 queued, at capacity/ });
    expect(indicator).toHaveClass("border-warning");
  });

  it("shows the live counts at xl and up", () => {
    jest.mocked(useMediaQuery).mockReturnValue(true);
    jest.mocked(useExecutions).mockReturnValue({
      runningCount: 1, queuedCount: 2, runningCapacity: 4, queuedCapacity: 10, loading: false,
    } as ReturnType<typeof useExecutions>);
    render(<ParallelThreads />);
    expect(useExecutions).toHaveBeenCalled();
    expect(screen.getByText("PARALLEL")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /1 of 4 running, 2 queued$/ })).toHaveClass("border-border");
  });
});
