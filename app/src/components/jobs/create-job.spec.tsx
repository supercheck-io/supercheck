import { fireEvent, render, screen } from "@testing-library/react";

import { CreateJob } from "./create-job";

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));
jest.mock("@/actions/create-job", () => ({ createJob: jest.fn() }));
jest.mock("@/hooks/use-jobs", () => ({ invalidateJobCaches: jest.fn() }));
jest.mock("./cron-scheduler", () => ({ __esModule: true, default: () => null }));
jest.mock("./next-run-display", () => ({ __esModule: true, default: () => null }));
jest.mock("@/components/shared/test-selector", () => ({ __esModule: true, default: ({ required }: { required: boolean }) => <p>{required ? "warns" : "neutral"}</p> }));

it("warns about missing tests only after Next is pressed, and does not go on", async () => {
  const onSave = jest.fn();
  render(<CreateJob hideAlerts onSave={onSave} selectedTests={[]} />);
  expect(screen.getByText("neutral")).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Nightly" } });
  fireEvent.click(screen.getByRole("button", { name: "Next: alert settings" }));
  expect(await screen.findByText("warns")).toBeInTheDocument();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(onSave).not.toHaveBeenCalled();
});

it("warns about missing tests when Enter submits the form", async () => {
  const onSave = jest.fn();
  render(<CreateJob hideAlerts onSave={onSave} selectedTests={[]} />);
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Nightly" } });
  fireEvent.submit(screen.getByLabelText("Title").closest("form")!);
  expect(await screen.findByText("warns")).toBeInTheDocument();
  expect(onSave).not.toHaveBeenCalled();
});
