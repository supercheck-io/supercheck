import { beforeReopen, runStart } from "./incident-open-period";

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second));

it("counts a run for the outage it read, also when the incident reopened just before that read", () => {
  for (const [requested, reopened] of [[1, 2], [2, 1], [1, null]] as const) {
    const incident = { reopenedAt: reopened === null ? null : at(reopened) };
    expect(beforeReopen(incident, { createdAt: runStart(incident, at(requested)), completedAt: at(9) })).toBe(false);
  }
  expect(beforeReopen({ reopenedAt: at(5) }, { createdAt: runStart({ reopenedAt: null }, at(1)), completedAt: at(9) })).toBe(true);
});
