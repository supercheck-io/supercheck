import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

import { SreMessageContent } from "./sre-message-content";

jest.mock("recharts", () => {
  const passthrough = ({
    children,
    dataKey,
    fill,
    stroke,
  }: {
    children?: ReactNode;
    dataKey?: string;
    fill?: string;
    stroke?: string;
  }) => <div data-chart-prop={dataKey ?? fill ?? stroke}>{children}</div>;

  return {
    Area: passthrough,
    AreaChart: passthrough,
    Bar: passthrough,
    BarChart: passthrough,
    Brush: passthrough,
    CartesianGrid: passthrough,
    Legend: passthrough,
    Line: passthrough,
    LineChart: passthrough,
    ResponsiveContainer: passthrough,
    Tooltip: passthrough,
    XAxis: passthrough,
    YAxis: passthrough,
  };
});

describe("SreMessageContent", () => {
  it("wraps a long unbroken word inside the message", () => {
    const { container } = render(<SreMessageContent content={"x".repeat(400)} />);
    expect(container.firstElementChild).toHaveClass("break-words");
  });

  it("renders common Copilot markdown without exposing raw markers", () => {
    render(
      <SreMessageContent
        content={"## Root cause\n1. **API** returned `500`\n- Check logs"}
      />,
    );

    expect(screen.getByText("Root cause")).toBeInTheDocument();
    expect(screen.getByText("API")).toBeInTheDocument();
    expect(screen.getByText("500")).toBeInTheDocument();
    expect(screen.getByText("Check logs")).toBeInTheDocument();
    expect(screen.queryByText("**API**")).not.toBeInTheDocument();
  });

  it("shows escaped evidence text literally and never as formatting", () => {
    const { container } = render(
      <SreMessageContent content={"- **build\\_42 \\*\\*x\\*\\*** (deployment): see \\[docs\\]\\(https://evil.example\\) \\`rm\\`"} />,
    );
    expect(screen.getByText("build_42 **x**")).toBeInTheDocument();
    expect(container.textContent).toContain("see [docs](https://evil.example) `rm`");
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector("code")).toBeNull();
  });

  it("keeps backslashes inside code spans", () => {
    render(<SreMessageContent content={"Run `sed 's/\\(.*\\)/x/'` now"} />);
    expect(screen.getByText("sed 's/\\(.*\\)/x/'")).toBeInTheDocument();
  });

  it("renders markdown tables", () => {
    render(
      <SreMessageContent
        content={
          "| Service | Status |\n| --- | --- |\n| checkout-api | failing |"
        }
      />,
    );

    expect(
      screen.getByRole("columnheader", { name: "Service" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("cell", { name: "checkout-api" }),
    ).toBeInTheDocument();
  });

  it("keeps escaped query pipes inside the same table cell", () => {
    render(<SreMessageContent content={'| Source | Query |\n| --- | --- |\n| Loki | `{service="checkout"} \\|= "error"` |'} />);
    expect(screen.getByRole("cell", { name: '{service="checkout"} |= "error"' })).toBeInTheDocument();
    expect(screen.getAllByRole("cell")).toHaveLength(2);
  });

  it("renders single-column markdown tables", () => {
    render(<SreMessageContent content={"| Service |\n|---|\n| checkout |"} />);
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "checkout" })).toBeInTheDocument();
  });

  it("shows a chart with no numeric values as code instead of an empty chart", () => {
    render(<SreMessageContent content={["```chart", JSON.stringify({ type: "bar", xKey: "x", series: [{ key: "y", label: "Y" }], data: [{ x: "a", y: "n/a" }] }), "```"].join("\n")} />);
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
    expect(screen.getByText("chart")).toBeInTheDocument();
  });

  it("says there is no data to chart when the chart has no rows", () => {
    render(<SreMessageContent content={["```chart", JSON.stringify({ type: "line", xKey: "t", series: [{ key: "y", label: "Y" }], data: [] }), "```"].join("\n")} />);
    expect(screen.getByText("No data to chart")).toBeInTheDocument();
    expect(screen.queryByText("chart")).not.toBeInTheDocument();
  });

  it("shows a short placeholder, not raw JSON, while a chart fence is still streaming", () => {
    const { container } = render(<SreMessageContent isStreaming content={'Here:\n```chart\n{"type":"line","xKey":"t"'} />);
    expect(screen.getByText("Preparing chart…")).toBeInTheDocument();
    expect(container.querySelector("pre")).toBeNull();
    expect(screen.queryByText(/xKey/)).not.toBeInTheDocument();
  });

  it("shows an unclosed chart fence as code once the message has finished", () => {
    const { container } = render(<SreMessageContent content={'Here:\n```chart\n{"type":"line","xKey":"t"'} />);
    expect(screen.queryByText("Preparing chart…")).not.toBeInTheDocument();
    expect(container.querySelector("pre")).not.toBeNull();
  });

  it("does not turn a missing chart observation into zero", () => {
    render(<SreMessageContent content={["```chart", JSON.stringify({ type: "line", title: "Errors", xKey: "time", series: [{ key: "errors", label: "Error count" }], data: [{ time: "10:00", errors: 5 }, { time: "10:01" }] }), "```"].join("\n")} />);
    expect(screen.getByText("No data")).toBeInTheDocument();
    expect(screen.queryByText("0")).not.toBeInTheDocument();
  });

  it("renders validated chart blocks", () => {
    render(
      <SreMessageContent
        content={[
          "```chart",
          JSON.stringify({
            type: "bar",
            title: "Error rate",
            sources: [
              {
                label: "Prometheus",
                type: "prometheus",
                evidenceIds: ["ev-prometheus-errors"],
              },
            ],
            xKey: "minute",
            series: [{ key: "errors", label: "Errors" }],
            data: [{ minute: "10:00", errors: 5 }],
          }),
          "```",
        ].join("\n")}
      />,
    );

    expect(screen.getByText("Error rate")).toBeInTheDocument();
    expect(screen.getByText("Errors")).toBeInTheDocument();
    expect(screen.getByText("5")).toBeInTheDocument();
    expect(screen.getByText("Prometheus")).toBeInTheDocument();
    expect(screen.getByText("prometheus")).toBeInTheDocument();
    expect(screen.getByText("1 evidence")).toBeInTheDocument();
    expect(
      screen
        .getByText("Prometheus")
        .closest(
          "[title='Prometheus · prometheus · Evidence: ev-prometheus-errors']",
        ),
    ).toBeInTheDocument();
  });

  it("renders area chart metadata and dense data controls", () => {
    render(
      <SreMessageContent
        content={[
          "```chart",
          JSON.stringify({
            type: "area",
            title: "Cluster memory",
            description: "Recent Kubernetes node memory pressure.",
            xKey: "minute",
            series: [{ key: "memory", label: "Memory %" }],
            data: Array.from({ length: 13 }, (_, index) => ({
              minute: `10:${String(index).padStart(2, "0")}`,
              memory: 70 + index,
            })),
          }),
          "```",
        ].join("\n")}
      />,
    );

    expect(screen.getByText("Cluster memory")).toBeInTheDocument();
    expect(
      screen.getByText("Recent Kubernetes node memory pressure."),
    ).toBeInTheDocument();
    expect(screen.getByText("Memory %")).toBeInTheDocument();
    expect(screen.getByText("82")).toBeInTheDocument();
  });

  it("keeps markdown for a 600-line reply and windows only pathological output", () => {
    const content = ["## Findings", ...Array.from({ length: 599 }, (_, i) => `- point ${i}`)].join("\n");
    render(<SreMessageContent content={content} />);
    expect(screen.getByText("Findings")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: /Large Copilot output/ })).not.toBeInTheDocument();
  });

  it("windows 10,000-line outputs instead of creating 10,000 DOM rows", async () => {
    const heightSpy = jest
      .spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockReturnValue(384);
    const widthSpy = jest
      .spyOn(HTMLElement.prototype, "clientWidth", "get")
      .mockReturnValue(800);
    const content = Array.from(
      { length: 10_000 },
      (_, index) => `2026-08-18T00:00:00Z log line ${index + 1}`,
    ).join("\n");

    const renderStartedAt = performance.now();
    const { container } = render(<SreMessageContent content={content} />);
    expect(performance.now() - renderStartedAt).toBeLessThan(500);

    expect(
      screen.getByRole("region", {
        name: "Large Copilot output, 10000 lines",
      }),
    ).toBeInTheDocument();
    await waitFor(() => {
      const renderedRows = container.querySelectorAll("[data-index]");
      expect(renderedRows.length).toBeGreaterThan(0);
      expect(renderedRows.length).toBeLessThan(100);
    });
    heightSpy.mockRestore();
    widthSpy.mockRestore();
  });

  it("links only real web URLs and drops horizontal rules", () => {
    const { container } = render(
      <SreMessageContent content={"See [runbook](https://example.com/rb) and [Log 1](#).\n\n---\n\nDone"} />,
    );
    expect(screen.getByRole("link", { name: /^runbook/ })).toHaveAttribute("href", "https://example.com/rb");
    expect(screen.queryByRole("link", { name: "Log 1" })).toBeNull();
    expect(screen.getByText(/Log 1/)).toBeInTheDocument();
    expect(container.textContent).not.toContain("---");
    expect(container.textContent).not.toContain("](#)");
  });

  it("links Supercheck detail pages in the same tab, and nothing else that is relative", () => {
    const id = "018f0000-0000-7000-8000-000000000001";
    render(<SreMessageContent content={`[API](/monitors/${id}) [Run](/runs/${id}) [Req](/requirements/${id}) [x](/settings/${id}) [y](/monitors/../admin)`} />);
    expect(screen.getByRole("link", { name: "API" })).toHaveAttribute("href", `/monitors/${id}`);
    expect(screen.getByRole("link", { name: "API" })).not.toHaveAttribute("target");
    expect(screen.getByRole("link", { name: "Run" })).toHaveAttribute("href", `/runs/${id}`);
    expect(screen.getByRole("link", { name: "Req" })).toHaveAttribute("href", `/requirements/${id}`);
    expect(screen.queryByRole("link", { name: "x" })).toBeNull();
    expect(screen.queryByRole("link", { name: "y" })).toBeNull();
  });

  it("shows the real host when a link label names a different site", () => {
    render(<SreMessageContent content={"[docs.supercheck.io](https://evil.example/x) and [example.com/a](https://example.com/a)"} />);
    expect(screen.getByRole("link", { name: /docs\.supercheck\.io/ })).toHaveTextContent("(evil.example)");
    expect(screen.getByRole("link", { name: /example\.com\/a/ })).not.toHaveTextContent("(example.com)");
  });

  it("compares the label host exactly, so a lookalike subdomain still shows the real host", () => {
    render(<SreMessageContent content={"[safe.evil.example](https://evil.example/x)"} />);
    expect(screen.getByRole("link", { name: /safe\.evil\.example/ })).toHaveTextContent("(evil.example)");
  });
});

describe("SreMessageContent citations", () => {
  const loki = {
    id: "connector_0123456789abcdef01234567",
    sourceType: "loki",
    title: "Loki logs: pool exhausted",
    summary: "12 matching lines",
    sourceUri: "https://loki.example.test/explore",
    evidenceType: "log",
    observedAt: "2026-11-19T04:00:00.000Z",
    citationQuery: '{service="checkout"}',
    rawContentExcerpt: null,
  };

  it("turns cited ids into numbered footnotes that open the saved evidence", async () => {
    render(
      <SreMessageContent
        citations={[loki]}
        content={"Loki shows 500s (evidence: `connector_0123456789abcdef01234567`, `connector_ffffffffffffffffffffffff`). Again `connector_0123456789abcdef01234567`."}
      />,
    );
    expect(screen.queryByText(/connector_/)).not.toBeInTheDocument();
    expect(screen.queryByText(/evidence:/)).not.toBeInTheDocument();
    const sources = screen.getByRole("list", { name: "Sources" });
    expect(sources).toHaveTextContent(/\[1\]\s*Loki\s*· Loki logs: pool exhausted/);
    expect(sources).toHaveTextContent(/\[2\]\s*Live result, not saved/);
    // The same id keeps its number on a second mention.
    expect(screen.getAllByRole("button", { name: /^Citation 1: Loki/ })).toHaveLength(2);
    fireEvent.click(screen.getAllByRole("button", { name: /^Citation 1: Loki/ })[0]!);
    expect(await screen.findByRole("dialog")).toHaveTextContent("12 matching lines");
  });

  it("matches ids case-insensitively and leaves mixed lists with an uncited uuid as written", () => {
    render(
      <SreMessageContent
        citations={[loki]}
        content={"Loki (evidence: CONNECTOR_0123456789ABCDEF01234567). Also evidence: 01a1f039-9ef8-71d7-8e65-0823c827c42d, x."}
      />,
    );
    expect(screen.getByRole("button", { name: /^Citation 1: Loki/ })).toBeInTheDocument();
    expect(screen.getByText(/evidence: 01a1f039-9ef8-71d7-8e65-0823c827c42d, x\./)).toBeInTheDocument();
  });

  it("renders a citation inside bold text as a footnote", () => {
    render(<SreMessageContent citations={[loki]} content={"**Evidence: connector_0123456789abcdef01234567**"} />);
    expect(screen.queryByText(/\[\[cite/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Citation 1: Loki/ })).toBeInTheDocument();
  });

  it("leaves uncited uuids, code spans and link targets intact", () => {
    render(
      <SreMessageContent
        citations={[loki]}
        content={"Monitor run evidence 01a1f039-9ef8-71d7-8e65-0823c827c42d failed. Run `curl /x/connector_0123456789abcdef01234567` or open [logs](https://loki.example.test/x?id=connector_0123456789abcdef01234567)."}
      />,
    );
    expect(screen.getByText(/evidence 01a1f039-9ef8-71d7-8e65-0823c827c42d failed/)).toBeInTheDocument();
    expect(screen.getByText("curl /x/connector_0123456789abcdef01234567")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /logs/ })).toHaveAttribute("href", "https://loki.example.test/x?id=connector_0123456789abcdef01234567");
    expect(screen.queryByRole("list", { name: "Sources" })).not.toBeInTheDocument();
  });

  it("leaves ids alone when no citations are given, and keeps unrelated uuids as text", () => {
    render(<SreMessageContent content={"Run `connector_0123456789abcdef01234567` for monitor 01a1f039-9ef8-71d7-8e65-0823c827c42d."} />);
    expect(screen.getByText("connector_0123456789abcdef01234567")).toBeInTheDocument();
    render(<SreMessageContent citations={[]} content={"Monitor 01a1f039-9ef8-71d7-8e65-0823c827c42d was down."} />);
    expect(screen.getByText(/Monitor 01a1f039/)).toBeInTheDocument();
  });
});

it("renders *italic* text, and leaves wildcards and multiplication alone", () => {
  const { container } = render(<SreMessageContent content={"The pool was *nearly* full. Search status:* or name:* and 2 * 3 * 4, files *.ts and *.js."} />);
  expect([...container.querySelectorAll("em")].map((em) => em.textContent)).toEqual(["nearly"]);
  expect(container).toHaveTextContent("Search status:* or name:* and 2 * 3 * 4, files *.ts and *.js.");
});

it("keeps the asterisks of a cron expression that fills a table cell", () => {
  render(<SreMessageContent content={"| Job | Schedule |\n| --- | --- |\n| Sync | */5 * * * * |\n| Ping | * * * * * |"} />);
  expect(screen.getByText("*/5 * * * *")).toBeInTheDocument();
  expect(screen.getByText("* * * * *")).toBeInTheDocument();
});
