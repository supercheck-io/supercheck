import { statusCardsGridClass } from "./status-cards-grid";

describe("statusCardsGridClass", () => {
  it("sizes the grid to the cards shown, so a missing Job ID card leaves no gap", () => {
    expect(statusCardsGridClass(true)).toContain("xl:grid-cols-7");
    // Seven cards in one row on a tablet cut every label.
    expect(statusCardsGridClass(true)).toContain("md:grid-cols-3");
    expect(statusCardsGridClass(false)).toContain("md:grid-cols-3");
    expect(statusCardsGridClass(false)).toContain("xl:grid-cols-6");
    expect(statusCardsGridClass(false)).not.toContain("xl:grid-cols-7");
  });
});
