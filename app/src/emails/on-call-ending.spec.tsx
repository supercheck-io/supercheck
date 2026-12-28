/** @jest-environment node */
import { renderToStaticMarkup } from "react-dom/server";
import { OnCallEndingEmail } from "./on-call-ending";

it.each([
  [new Date("2026-03-01T00:00:00Z"), "To keep paging, choose Plus or Pro before that date."],
  [null, "Paging starts again when you choose Plus or Pro."],
])("names the plans that have paging (ends %s)", (endsAt, sentence) => {
  expect(renderToStaticMarkup(OnCallEndingEmail({ organizationName: "Acme", endsAt, plansUrl: "https://app.supercheck.io/subscribe" }))).toContain(sentence);
});
