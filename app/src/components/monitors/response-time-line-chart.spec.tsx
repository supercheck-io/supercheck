import { fireEvent, render, screen } from "@testing-library/react";
import { ResponseTimeBarChart, ResponseTimeTooltip } from "./response-time-line-chart";

describe("ResponseTimeBarChart states", () => {
  it("shows a skeleton while loading", () => {
    render(<ResponseTimeBarChart data={[]} loading />);
    expect(screen.getByLabelText("Loading response times")).toBeInTheDocument();
  });

  it("offers a retry on error", () => {
    const onRetry = jest.fn();
    render(<ResponseTimeBarChart data={[]} error="Couldn't load this range." onRetry={onRetry} />);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalled();
  });

  it("is empty when every bucket is a gap (no NaN axis)", () => {
    render(
      <ResponseTimeBarChart
        data={[{ name: "10:00", time: null, total: 0, up: 0 }]}
        empty={{ heading: "No response times in this range", hint: "Only checks that were up have a response time." }}
      />,
    );
    expect(screen.getByText("No response times in this range")).toBeInTheDocument();
  });

  it("explains the dashed line when first token is drawn", () => {
    render(<ResponseTimeBarChart data={[{ name: "10:00", time: 120, firstToken: 40 }]} description="Average of up checks per hour." showFirstToken />);
    expect(screen.getByText("Average of up checks per hour. Solid: total time. Dashed: first token.")).toBeInTheDocument();
  });
});

describe("ResponseTimeTooltip", () => {
  const show = (payload: object) => render(<ResponseTimeTooltip active payload={[{ payload: payload as never }]} />);

  it("shows a bucket's average, first token and checks", () => {
    show({ name: "14:00", fullDate: "Dec 3, 14:00 – 14:15", time: 240, firstToken: 80.4, total: 3, up: 2 });
    expect(screen.getByText("Dec 3, 14:00 – 14:15")).toBeInTheDocument();
    expect(screen.getByText("Average")).toBeInTheDocument();
    expect(screen.getByText("240 ms")).toBeInTheDocument();
    expect(screen.getByText("80 ms")).toBeInTheDocument();
    expect(screen.getByText("2 of 3")).toBeInTheDocument();
  });

  it("says a bucket of failed checks has no up response, and an empty one has none", () => {
    const { unmount } = show({ name: "14:00", time: null, total: 2, up: 0 });
    expect(screen.getByText("No up checks")).toBeInTheDocument();
    unmount();
    const { unmount: unmountNoLatency } = show({ name: "14:00", time: null, total: 1, up: 1 });
    expect(screen.getByText("No latency recorded")).toBeInTheDocument();
    expect(screen.queryByText("No up checks")).toBeNull();
    unmountNoLatency();
    show({ name: "14:00", time: null, total: 0, up: 0 });
    expect(screen.getByText("None")).toBeInTheDocument();
  });

  it("shows a single run's status", () => {
    show({ name: "14:00", time: 5000, isUp: false });
    expect(screen.getByText("Response")).toBeInTheDocument();
    expect(screen.getByText("Down")).toBeInTheDocument();
  });

  it("renders nothing when inactive", () => {
    const { container } = render(<ResponseTimeTooltip active={false} payload={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});
