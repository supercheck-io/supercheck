/** @jest-environment node */
jest.mock("../pinned-fetch", () => ({
  fetchConnectorEndpoint: (...args: Parameters<typeof fetch>) => global.fetch(...args),
}));

import { createDirectConnector } from "../direct-connectors";
import { cloudWatchStats, cloudWatchSummary } from "./cloudwatch-metrics";

const start = new Date("2026-06-21T10:00:00Z");
const end = new Date("2026-06-21T11:00:00Z");
const at = (index: number) => new Date(end.getTime() - (index + 1) * 1000).toISOString();

type Page = { values: number[]; from: number; status?: string; next?: string };
const page = ({ values, from, status = "Complete", next }: Page) => `
  <GetMetricDataResponse><GetMetricDataResult>
    ${next ? `<NextToken>${next}</NextToken>` : ""}
    <MetricDataResults><member>
      <Id>m1</Id><Label>CPUUtilization</Label><StatusCode>${status}</StatusCode>
      <Timestamps>${values.map((_, i) => `<member>${at(from + i)}</member>`).join("")}</Timestamps>
      <Values>${values.map((v) => `<member>${v}</member>`).join("")}</Values>
    </member></MetricDataResults>
  </GetMetricDataResult></GetMetricDataResponse>`;

// Serves points newest first and pages after MaxDatapoints, as GetMetricData documents. `serverPage` forces smaller pages.
function cloudWatchServer(points: number[], serverPage = Infinity) {
  const requests: URLSearchParams[] = [];
  global.fetch = jest.fn(async (_url: string, init: RequestInit) => {
    const body = new URLSearchParams(init.body as string);
    requests.push(body);
    const from = Number(body.get("NextToken") ?? 0);
    const to = from + Math.min(Number(body.get("MaxDatapoints")), serverPage);
    const more = to < points.length;
    return new Response(page({ values: points.slice(from, to), from, status: more ? "PartialData" : "Complete", next: more ? String(to) : undefined }));
  }) as unknown as typeof fetch;
  return requests;
}

const createConnector = () =>
  createDirectConnector({
    id: "c1", type: "aws_cloudwatch", riskLevel: "low", permissionLevel: "read", sideEffectLevel: "none",
    surfaces: ["metrics"], evidenceTypes: ["metric"], requires: [], status: "configured", scopedServiceIds: [],
    defaultTimeWindowMinutes: 60, outputLimits: { maxRows: 5, maxBytes: 1024, maxSeconds: 10 },
    endpointUrl: "https://monitoring.us-east-1.amazonaws.com", credential: { apiKey: "access-key", secret: "secret-key" },
  });
const searchParams = (maxSeconds = 10) => ({
  serviceId: "s1", query: "namespace:AWS/EC2 metric:CPUUtilization", timeWindow: { start, end },
  budget: { maxRows: 5, maxBytes: 100_000, maxSeconds, maxCost: 0 },
});
const search = (maxSeconds = 10) => createConnector().search(searchParams(maxSeconds));

describe("CloudWatch metric data", () => {
  const originalFetch = global.fetch;
  afterEach(() => { global.fetch = originalFetch; jest.restoreAllMocks(); });

  it("reports a spike that is older than the newest points", async () => {
    const requests = cloudWatchServer(Array.from({ length: 60 }, (_, i) => (i === 50 ? 99 : 1)));
    const [item] = await search();
    expect(requests).toHaveLength(1);
    expect(item.summary).toBe(`60 datapoints · latest 1 · min 1 · max 99 at ${at(50)} · avg 2.63333`);
    const raw = JSON.parse(item.rawContent as string);
    expect(raw).toMatchObject({ incomplete: false, stats: { points: 60, max: 99, maxAt: at(50) }, values: ["1", "1", "1", "1", "1"] });
    expect(raw.timestamps).toHaveLength(5);
  });

  it("follows NextToken with otherwise unchanged parameters", async () => {
    const requests = cloudWatchServer([1, 2, 3, 4, 50], 2);
    const items = await search();
    expect(items).toHaveLength(1);
    expect(items[0].summary).toContain(`5 datapoints · latest 1 · min 1 · max 50 at ${at(4)}`);
    expect(items[0].summary).not.toContain("incomplete");
    expect(requests.map((r) => r.get("NextToken"))).toEqual([null, "2", "4"]);
    const stable = requests.map((r) => { r.delete("NextToken"); return r.toString(); });
    expect(new Set(stable).size).toBe(1);
  });

  it("says so when the page limit, the time budget, an error or CloudWatch itself leaves points unread", async () => {
    const requests = cloudWatchServer(Array(20).fill(1), 1);
    expect((await search())[0].summary).toContain("incomplete");
    expect(requests).toHaveLength(5);

    let clock = Date.now();
    jest.spyOn(Date, "now").mockImplementation(() => (clock += 600));
    const slow = cloudWatchServer(Array(20).fill(1), 1);
    expect((await search(2))[0].summary).toContain("incomplete");
    expect(slow.length).toBeLessThan(5);
    jest.restoreAllMocks();

    global.fetch = jest.fn()
      .mockResolvedValueOnce(new Response(page({ values: [3], from: 0, status: "PartialData", next: "n" })))
      .mockResolvedValue(new Response("", { status: 500 })) as unknown as typeof fetch;
    expect((await search())[0].summary).toMatch(/^1 datapoint · latest 3 · incomplete/);

    global.fetch = jest.fn().mockResolvedValue(new Response(page({ values: [], from: 0, status: "InternalError" }))) as unknown as typeof fetch;
    expect((await search())[0].summary).toMatch(/^0 datapoints · incomplete/);
  });

  it("marks the search as truncated only while the last read was incomplete", async () => {
    const connector = createConnector();
    cloudWatchServer(Array(20).fill(1), 1);
    await connector.search(searchParams());
    expect(connector.lastSearchTruncated).toBe(true);
    cloudWatchServer([1, 2]);
    await connector.search(searchParams());
    expect(connector.lastSearchTruncated).toBe(false);
    cloudWatchServer(Array(20).fill(1), 1);
    await connector.search(searchParams());
    global.fetch = jest.fn(async () => new Response("<DescribeAlarmsResponse/>")) as unknown as typeof fetch;
    await connector.search({ ...searchParams(), query: "cpu" });
    expect(connector.lastSearchTruncated).toBe(false);
  });

  it("still fails when the first page fails", async () => {
    global.fetch = jest.fn().mockResolvedValue(new Response("", { status: 403 })) as unknown as typeof fetch;
    await expect(search()).rejects.toThrow("credentials rejected");
  });

  it("ignores values that are not numbers", () => {
    const series = { label: "x", statusCode: "Complete", values: ["", "abc", "2", "4"], timestamps: ["a", "b", "c"] };
    expect(cloudWatchStats(series)).toEqual({ points: 2, min: 2, max: 4, maxAt: null, avg: 3 });
    expect(cloudWatchSummary(series, false)).toEqual(["4 datapoints", "min 2", "max 4", "avg 3"]);
  });
});
