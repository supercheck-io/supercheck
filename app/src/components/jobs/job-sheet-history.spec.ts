import { closeJobSheet, openJobSheet, resetJobSheetHistory } from "./job-sheet-history";

const router = () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() });
beforeEach(() => resetJobSheetHistory());

it("goes Back when the sheet was opened from the list, leaving no duplicate /jobs entry", () => {
  const r = router();
  openJobSheet(r, "j1");
  expect(r.push).toHaveBeenCalledWith("/jobs?job=j1", { scroll: false });
  closeJobSheet(r, "/jobs");
  expect(r.back).toHaveBeenCalledTimes(1);
  expect(r.replace).not.toHaveBeenCalled();
  // a second close (e.g. a deep link afterwards) replaces
  closeJobSheet(r, "/jobs");
  expect(r.replace).toHaveBeenCalledWith("/jobs", { scroll: false });
});

it("replaces for a deep link, since there is no list entry to go back to", () => {
  const r = router();
  closeJobSheet(r, "/jobs");
  expect(r.replace).toHaveBeenCalledWith("/jobs", { scroll: false });
  expect(r.back).not.toHaveBeenCalled();
});
