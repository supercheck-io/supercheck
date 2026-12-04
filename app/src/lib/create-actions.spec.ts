import { createAction } from "./create-actions";

it("the Create page Service links to the services page with the form open", () => {
  expect(createAction("sre-service").url).toBe("/services?create=true");
});
