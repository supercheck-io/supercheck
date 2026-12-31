import { latestRunsNote } from "./analytics-description";

it("says which runs a chart draws only when it leaves some out", () => {
  expect(latestRunsNote(100, 240)).toBe(", latest 100 runs");
  expect(latestRunsNote(100, 100)).toBe("");
  // Runs without results are not drawn, but nothing was cut off.
  expect(latestRunsNote(8, 12)).toBe("");
});
