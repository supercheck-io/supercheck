import { render, screen } from "@testing-library/react";

jest.mock("@/lib/describe-schedule", () => ({ ...jest.requireActual("@/lib/describe-schedule"), viewerTimeZone: () => "Asia/Kolkata" }));
import NextRunDisplay from "./next-run-display";

it("says when the schedule runs in the time of the person, and follows the picker", () => {
  const { rerender, container } = render(<NextRunDisplay cronExpression="0 4 * * *" />);
  expect(screen.getByRole("status")).toHaveTextContent(/^Every day at 9:30 AM your time \(India\), which is 4:00 AM UTC\. Next run: (today|tomorrow)\.$/);
  rerender(<NextRunDisplay cronExpression="0 5 * * *" />);
  expect(screen.getByRole("status")).toHaveTextContent("Every day at 10:30 AM");
  rerender(<NextRunDisplay cronExpression="0 0 30 2 *" />);
  expect(screen.getByRole("status")).toHaveTextContent("Next run: No date");
  rerender(<NextRunDisplay cronExpression=" " />);
  expect(container).toBeEmptyDOMElement();
});
