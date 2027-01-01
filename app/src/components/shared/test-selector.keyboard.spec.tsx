import { fireEvent, render, screen } from "@testing-library/react";
import TestSelector from "./test-selector";

jest.mock("@/hooks/use-tests", () => ({ useTests: () => ({ tests: [], loading: false }) }));

it("lets Enter remove a test, like every other button", () => {
  render(<TestSelector selectedTests={[{ id: "t1", name: "Checkout", type: "browser", tags: [] } as never]} onTestsSelected={jest.fn()} />);
  const remove = screen.getByRole("button", { name: "Remove test Checkout" });
  // false = the button's own click was cancelled.
  expect(fireEvent.keyDown(remove, { key: "Enter" })).toBe(true);
});
