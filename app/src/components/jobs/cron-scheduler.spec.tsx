import { render, screen, waitFor } from "@testing-library/react";
import CronScheduler from "./cron-scheduler";

let mockTheme = "light";
jest.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: mockTheme }) }));

const background = (container: HTMLElement) => getComputedStyle(container.querySelector(".ant-select-selector")!).backgroundColor;

describe("CronScheduler", () => {
  it("names every select and the cron field for screen readers", async () => {
    const { rerender } = render(<CronScheduler value="0 0 * * 0" onChange={jest.fn()} />);
    expect(screen.getByRole("textbox", { name: "Cron expression" })).toHaveValue("0 0 * * 0");
    expect(await screen.findByRole("combobox", { name: "Repeat every" })).toBeInTheDocument();
    expect(await screen.findByRole("combobox", { name: "Days of the week" })).toBeInTheDocument();
    expect(await screen.findByRole("combobox", { name: "Hours (UTC)" })).toBeInTheDocument();

    rerender(<CronScheduler value="0 0 1 1 *" onChange={jest.fn()} />);
    expect(await screen.findByRole("combobox", { name: "Months" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Days of the month" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByRole("combobox").every((select) => select.getAttribute("aria-label"))).toBe(true));
  });

  it("follows the dark theme", () => {
    const light = render(<CronScheduler value="0 0 * * 0" onChange={jest.fn()} />);
    const lightBackground = background(light.container);
    light.unmount();
    mockTheme = "dark";
    const dark = render(<CronScheduler value="0 0 * * 0" onChange={jest.fn()} />);
    expect(background(dark.container)).not.toBe(lightBackground);
    mockTheme = "light";
  });
});
