/** @jest-environment node */
jest.mock("@/utils/db", () => ({ db: {} }));
import { mergeSpans } from "./monitor-spans";

describe("mergeSpans", () => {
  it("joins overlapping and touching spans and sorts the rest", () => {
    expect(mergeSpans([{ start: 50, end: 60 }, { start: 0, end: 10 }, { start: 5, end: 20 }, { start: 20, end: 30 }])).toEqual([
      { start: 0, end: 30 },
      { start: 50, end: 60 },
    ]);
    expect(mergeSpans([])).toEqual([]);
  });
});
