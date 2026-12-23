import { escapeCSV } from "./csv";

describe("escapeCSV", () => {
  it.each(["=SUM(A1)", "+1", "-1", "@cmd", "\tx", "\rx"])("neutralises formula prefix %j", (value) => {
    const out = escapeCSV(value);
    expect(out.replace(/^"/, "").startsWith("'")).toBe(true);
  });

  it("quotes commas, quotes, newlines and carriage returns", () => {
    expect(escapeCSV("a,b")).toBe('"a,b"');
    expect(escapeCSV('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCSV("a\nb")).toBe('"a\nb"');
    expect(escapeCSV("a\rb")).toBe('"a\rb"');
  });

  it("leaves plain values alone and maps null to empty", () => {
    expect(escapeCSV("plain")).toBe("plain");
    expect(escapeCSV(null)).toBe("");
    expect(escapeCSV(undefined)).toBe("");
  });
});
