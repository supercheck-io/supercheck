import { tagStyle } from "./tag-style";

describe("tagStyle", () => {
  it("mixes the text with the theme foreground so any picked colour stays readable", () => {
    expect(tagStyle("#F59E0B")).toEqual({
      backgroundColor: "#F59E0B20",
      borderColor: "#F59E0B40",
      color: "color-mix(in oklab, #F59E0B 50%, var(--foreground))",
    });
  });

  it("mixes with the tooltip's own text colour inside a tooltip", () => {
    expect(tagStyle("#F59E0B", "--primary-foreground").color).toBe("color-mix(in oklab, #F59E0B 50%, var(--primary-foreground))");
  });

  it.each([null, undefined, ""])("leaves a tag without a colour to the badge: %p", (color) => {
    expect(tagStyle(color)).toEqual({});
  });
});
