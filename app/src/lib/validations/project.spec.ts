import { createProjectSchema, projectNameSchema } from "./project";

it.each(["Checkout", "Café Zürich", "東京 api", "billing_v2-eu"])("accepts the name %s", (name) => {
  expect(projectNameSchema.safeParse(name).success).toBe(true);
});

it.each(["Shop 😀", "a<b", "tab\there", "x".repeat(21), "   "])("refuses the name %j", (name) => {
  expect(projectNameSchema.safeParse(name).success).toBe(false);
});

it("trims the name and description before saving", () => {
  expect(createProjectSchema.parse({ name: "  Ops  ", description: " d " })).toEqual({ name: "Ops", description: "d" });
});
