import { fireEvent, render, screen } from "@testing-library/react";

import ErrorPage from "./error";

it("loads the page from the server again on Try Again", () => {
  jest.spyOn(console, "error").mockImplementation(() => {});
  const retry = jest.fn();
  const reset = jest.fn();
  render(<ErrorPage {...{ error: Object.assign(new Error("boom"), { digest: "abc123" }), retry, reset }} />);
  expect(screen.getByText("Error ID: abc123")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Try Again" }));
  // reset() only draws the same failed server result again.
  expect(retry).toHaveBeenCalledTimes(1);
  expect(reset).not.toHaveBeenCalled();
});
