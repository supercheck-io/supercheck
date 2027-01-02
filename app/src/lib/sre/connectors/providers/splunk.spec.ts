/** @jest-environment node */
import { assertReadOnlySpl, prepareSpl, searchSplunk, splStatisticsError, validateSplunk } from "./splunk";
import { makeContext, mockHttp, params } from "./provider-test-utils";

const endpoint = "https://splunk.example.com:8089";
const ndjson = (...rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

describe("splunk provider", () => {
  it.each([
    "index=main error | delete",
    "index=main | outputlookup bad.csv",
    "index=main | collect index=summary",
    "index=main | sumindex index=summary",
    "index=main | stash index=summary",
    "index=main | sendemail to=a@b.c",
    "index=main |OUTPUTLOOKUP x",
    "index=main | rest /services/server/info",
    "index=main [ | delete ]",
    "index=main | map search=\"search x\"",
    "index=main `macro`",
    "index=main | loadjob 1234.5",
    "| inputcsv secrets.csv",
    "index=a | fit LinearRegression x into m",
    "| from savedsearch:mysearch",
    "index=main | dbxoutput output=\"orders\"",
    "index=main | dbxlookup lookup=\"accounts\"",
  ])("rejects write or unsafe search %s", (spl) => {
    expect(() => assertReadOnlySpl(spl)).toThrow();
  });

  it("allows ordinary read commands and does not trip on words in strings", () => {
    expect(() => assertReadOnlySpl('index=main "please delete me" | stats count by host | sort - count')).not.toThrow();
  });

  it("strips user time modifiers and prefixes search", () => {
    expect(prepareSpl("index=main earliest=-30d latest=now error")).toBe("search index=main error");
    expect(prepareSpl("| tstats count where index=main")).toBe("| tstats count where index=main");
    expect(splStatisticsError("index=a error")).toMatch(/aggregate/);
    expect(splStatisticsError("index=a | stats count")).toBeNull();
  });

  it.each([
    ["index=main startdaysago=90 error", "search index=main error"],
    ["index=main daysago=30 enddaysago=1", "search index=main"],
    ["index=main searchtimespanhours=5 starttimeu=1700000000 endtimeu=1700009999", "search index=main"],
    ['index=main starttime="10/01/2026:00:00:00" endtime=10/05/2026:00:00:00 error', "search index=main error"],
  ])("strips the older time modifiers: %s", (spl, expected) => {
    expect(prepareSpl(spl)).toBe(expected);
  });

  it.each([
    'index=main "starttime=1700000000"',
    'index=main "job hoursago=5 done" error',
    'index=main "a | b earliest=5" error',
    'index=main "[billing]" "job hoursago=5 done"',
    `index=main "O'Brien" "job hoursago=5 done"`,
    "index=main | eval hoursago=5 | stats count",
    "index=main | where daysago=3",
    'index=main | eval note="x | y", latest=5 | stats count',
  ])("keeps quoted text and the fields of an eval or where: %s", (spl) => {
    expect(prepareSpl(spl)).toBe(`search ${spl}`);
  });

  it.each([
    ["| tstats count where index=main earliest=-30d", "| tstats count where index=main"],
    ["index=main | where x=1 | search earliest=-30d error", "search index=main | where x=1 | search error"],
    ['index=main earliest="-30d" "error"', 'search index=main "error"'],
    ['index=main "unclosed earliest=-30d error', 'search index=main "unclosed error'],
    ['index=main daysago=9"x earliest=-30d "', 'search index=main "'],
    ["index=main daysago earliest=1 =90", "search index=main"],
    // A subsearch hands its fields, and the text of a "search" field, to the outer search.
    ["index=main [search index=a | eval earliest=0, daysago=90 | return earliest daysago]", "search index=main [search index=a | eval | return earliest daysago]"],
    ['index=main [| makeresults | eval search="earliest=-30d now" | return $search]', 'search index=main [| makeresults | eval search=" now" | return $search]'],
    // Removing a value that holds a quote moves the later quotes, so this bracket is outside them afterwards.
    ['index=a earliest=1" [ search index=a | eval earliest=0 | return earliest ] earliest=1"', "search index=a [ search index=a | eval | return earliest ]"],
    ['index=a daysago=1" [ search index=a | eval earliest=0 | return earliest ] daysago=1"', "search index=a [ search index=a | eval | return earliest ]"],
    // Escapes and single quotes: this quote or pipe is not one for Splunk.
    ['index=main foo\\" earliest=-30d "x"', 'search index=main foo\\" "x"'],
    ["index=main error\\| where earliest=-30d", "search index=main error\\| where"],
    [`index=main | where x='a"b' | search earliest=-30d "y"`, `search index=main | where x='a"b' | search "y"`],
  ])("still strips a modifier that could widen the window: %s", (spl, expected) => {
    expect(prepareSpl(spl)).toBe(expected);
  });

  it.each(["index=main | earliest=1 delete", "index=main | earliest latest=1 =1 outputlookup x.csv", "| daysago=1 rest /services"])(
    "refuses a blocked command that a stripped modifier was hiding: %s",
    (spl) => {
      expect(() => prepareSpl(spl)).toThrow(/is not allowed/);
    },
  );

  it("keeps a computed field that shares a modifier name", () => {
    expect(prepareSpl("index=main | eval starttime=strftime(_time, \"%H\")")).toBe("search index=main | eval starttime=strftime(_time, \"%H\")");
  });

  it("posts a bounded export with token auth", async () => {
    const { http, calls } = mockHttp([{ text: ndjson({ preview: false, result: { _raw: "ERROR db timeout", _time: "2026-10-27T11:20:00.000+00:00", index: "main", sourcetype: "app", host: "h1" } }) }]);
    const result = await searchSplunk(makeContext(http, { secret: "tok" }, endpoint), params("index=main error"));
    expect(calls[0].url).toBe(`${endpoint}/services/search/jobs/export`);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].headers.Authorization).toBe("Bearer tok");
    const body = new URLSearchParams(calls[0].body);
    expect(body.get("search")).toBe("search index=main error | head 11");
    expect(body.get("max_count")).toBe("11");
    expect(body.get("earliest_time")).toBe(String(Date.parse("2026-10-27T11:00:00Z") / 1000));
    expect(body.get("latest_time")).toBe(String(Date.parse("2026-10-27T12:00:00Z") / 1000));
    expect(body.get("output_mode")).toBe("json");
    expect(body.get("count")).toBe("11");
    expect(body.get("max_time")).toBe("9");
    expect(calls[0].target).toBe("endpoint");
    expect(result.records[0]).toMatchObject({ evidenceType: "log", severity: "error" });
    expect(result.records[0].tags).toEqual(expect.arrayContaining(["index:main", "host:h1"]));
  });

  it("skips previews, tolerates partial lines, and flags truncation", async () => {
    const text = ndjson({ preview: true, result: { _raw: "preview" } }, { result: { _raw: "a" } }, { result: { _raw: "b" } }) + '{"result":{"_raw":"cut';
    const { http } = mockHttp([{ text, truncated: true }]);
    const result = await searchSplunk(makeContext(http, { secret: "t" }, endpoint), params("index=x"));
    expect(result.records.map((r) => r.rawContent)).toEqual(["a", "b"]);
    expect(result.truncated).toBe(true);
  });

  it("over-fetches log lines when the app asks for it, up to the log ceiling", async () => {
    const { http, calls } = mockHttp([{ text: "" }, { text: "" }]);
    await searchSplunk(makeContext(http, { secret: "t" }, endpoint), params("index=x", { maxRows: 5, logFetchRows: 100 }));
    expect(new URLSearchParams(calls[0].body).get("search")).toBe("search index=x | head 101");
    await searchSplunk(makeContext(http, { secret: "t" }, endpoint), params("index=x", { maxRows: 5, logFetchRows: 5000 }));
    expect(new URLSearchParams(calls[1].body).get("count")).toBe("301");
  });

  it("applies the row budget", async () => {
    const { http } = mockHttp([{ text: ndjson(...Array.from({ length: 5 }, (_, i) => ({ result: { count: String(i) } }))) }]);
    const result = await searchSplunk(makeContext(http, { secret: "t" }, endpoint), params("index=x | stats count", { maxRows: 2 }));
    expect(result.records).toHaveLength(2);
    expect(result.truncated).toBe(true);
    expect(result.records[0].evidenceType).toBe("metric");
  });

  it("maps fatal messages, auth failures and missing tokens", async () => {
    const fatal = { text: ndjson({ messages: [{ type: "FATAL", text: "Unknown search command 'foo'" }] }) };
    await expect(searchSplunk(makeContext(mockHttp([fatal]).http, { secret: "t" }, endpoint), params("index=x | foo"))).rejects.toThrow(/Unknown search command/);
    await expect(searchSplunk(makeContext(mockHttp([{ status: 401 }]).http, { secret: "t" }, endpoint), params("index=x"))).rejects.toThrow(/credentials rejected/);
    await expect(searchSplunk(makeContext(mockHttp([{}]).http, {}, endpoint), params("index=x"))).rejects.toThrow(/authentication token/);
    await expect(searchSplunk(makeContext(mockHttp([{}]).http, { secret: "t" }, endpoint), params("index=x | delete"))).rejects.toThrow(/not allowed/);
  });

  it("validates through current-context", async () => {
    const { http, calls } = mockHttp([{ json: { entry: [] } }]);
    await validateSplunk(makeContext(http, { secret: "t" }, endpoint));
    expect(calls[0].url).toContain("/services/authentication/current-context?output_mode=json");
    await expect(validateSplunk(makeContext(http, {}, endpoint))).rejects.toThrow(/token/);
  });
});

describe("splunk timechart", () => {
  const minute = (i: number) => new Date(Date.parse("2026-10-27T11:00:00Z") + i * 60_000).toISOString();
  const rows = (count: number, row: (i: number) => Record<string, unknown>) =>
    ndjson(...Array.from({ length: count }, (_, i) => ({ preview: false, result: { _time: minute(i), _span: "60", ...row(i) } })));

  it("summarizes each column over the whole window instead of returning the oldest rows", async () => {
    const { http, calls } = mockHttp([{ text: rows(60, (i) => ({ web1: i >= 50 ? "900" : "10", OTHER: "1" })) }]);
    const result = await searchSplunk(makeContext(http, { secret: "tok" }, endpoint), params("index=main | timechart span=1m count by host"));
    expect(new URLSearchParams(calls[0].body).get("search")).toBe("search index=main | timechart span=1m count by host | head 1001");
    expect(new URLSearchParams(calls[0].body).get("count")).toBe("1001");
    expect(result.records.map((r) => [r.title, r.summary])).toEqual([
      ["Splunk series: web1", "60 time buckets; last=900 min=10 max=900 (at 2026-10-27T11:50:00.000Z) avg=158.333"],
      ["Splunk series: OTHER", "60 time buckets; last=1 min=1 max=1 (at 2026-10-27T11:00:00.000Z) avg=1"],
    ]);
    expect(result.truncated).toBe(false);
  });

  it("keeps the rows when they are not one column per series", async () => {
    const long = rows(2, () => ({})).split("\n").filter(Boolean).flatMap((line) =>
      [["web1", "1"], ["web2", "900"]].map(([host, count]) => {
        const row = JSON.parse(line);
        return { ...row, result: { ...row.result, host, count } };
      }));
    const untable = await searchSplunk(makeContext(mockHttp([{ text: ndjson(...long) }]).http, { secret: "tok" }, endpoint), params("index=main | timechart span=1m count by host | untable _time host count"));
    expect(untable.records.map((r) => r.title)).toEqual(["Splunk result: host=web1, count=1", "Splunk result: host=web2, count=900", "Splunk result: host=web1, count=1", "Splunk result: host=web2, count=900"].map((title) => expect.stringContaining(title.slice(15))));
    const text = await searchSplunk(makeContext(mockHttp([{ text: rows(3, (i) => ({ version: i < 2 ? "1.4.0" : "1.5.0" })) }]).http, { secret: "tok" }, endpoint), params("index=main | timechart latest(version) as version"));
    expect(text.records).toHaveLength(3);
    expect(text.records[2].summary).toContain("version=1.5.0");
  });

  it("keeps the series of Splunk's own indexes", async () => {
    const { http } = mockHttp([{ text: rows(3, () => ({ _internal: "4", _spandays: "0" })) }]);
    const result = await searchSplunk(makeContext(http, { secret: "tok" }, endpoint), params("index=_internal | timechart count by index"));
    expect(result.records.map((r) => r.title)).toEqual(["Splunk series: _internal"]);
  });

  it("still summarizes a chart with empty cells", async () => {
    const { http } = mockHttp([{ text: rows(3, (i) => ({ web1: i === 1 ? "" : "4" })) }]);
    const result = await searchSplunk(makeContext(http, { secret: "tok" }, endpoint), params("index=main | timechart count by host"));
    expect(result.records.map((r) => r.summary)).toEqual([expect.stringContaining("2 time buckets; last=4")]);
  });

  it("returns plain rows when a later command drops the time", async () => {
    const { http } = mockHttp([{ text: ndjson({ preview: false, result: { peak: "900" } }) }]);
    const result = await searchSplunk(makeContext(http, { secret: "tok" }, endpoint), params("index=main | timechart count | stats max(count) as peak"));
    expect(result.records[0].title).toBe("Splunk result: peak=900");
  });
});

describe("unreadable Splunk export lines", () => {
  const run = (text: string) =>
    searchSplunk(
      makeContext(mockHttp([{ text }]).http, { secret: "t" }, "https://splunk.example.com:8089"),
      params("index=main"),
    );
  const row = JSON.stringify({ preview: false, result: { _raw: "service ok" } });

  it("marks the result partial when a line between two results is broken", async () => {
    const result = await run([row, '{"result":', row].join("\n"));
    expect([result.records.length, result.truncated]).toEqual([2, true]);
  });

  it.each(["<html>\n<body>Sign in</body>\n</html>", '{"error":"Access denied"}'])(
    "fails when no line is an export line: %s",
    async (text) => {
      await expect(run(text)).rejects.toThrow("Check the URL and access");
    },
  );

  it("keeps an export without matches complete", async () => {
    await expect(run('{"preview":false,"lastrow":true}\n')).resolves.toEqual({ records: [], truncated: false });
  });
});
