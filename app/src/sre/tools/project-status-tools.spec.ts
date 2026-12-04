/** @jest-environment node */

jest.mock("@/utils/db", () => ({ db: { select: jest.fn() } }));

import { createSreProjectStatusTools } from "./project-status-tools";

const { db: mockDb } = jest.requireMock("@/utils/db") as { db: { select: jest.Mock } };

const scope = { organizationId: "org-1", projectId: "p-1", canViewMonitors: true };
const run = (t: { execute?: (input: never, options: never) => unknown }, input: unknown = {}) =>
  t.execute!(input as never, { toolCallId: "t", messages: [] } as never);

describe("Copilot project status tools", () => {
  beforeEach(() => mockDb.select.mockReset());

  it("offers each tool only to roles that may view it", () => {
    expect(Object.keys(createSreProjectStatusTools(scope))).toEqual(["listMonitorStatus"]);
    expect(Object.keys(createSreProjectStatusTools({ ...scope, canViewMonitors: false }))).toEqual([]);
  });

  it("counts monitors by status in SQL and lists those that are not up, with cleaned names", async () => {
    const counts = { from: () => counts, where: () => counts, groupBy: () => Promise.resolve([{ status: "up", count: 1 }, { status: "down", count: "2" }]) };
    const list = {
      from: () => list,
      where: () => list,
      orderBy: () => list,
      limit: () =>
        Promise.resolve([
          { id: "m1", name: "Nightly <export>", type: "heartbeat", status: "down", lastCheckAt: null },
          { id: "m2", name: "Legacy TLS", type: "website", status: "down", lastCheckAt: new Date("2026-12-04T04:01:00Z") },
        ]),
    };
    mockDb.select.mockReturnValueOnce(counts).mockReturnValueOnce(list);
    const result = await run(createSreProjectStatusTools(scope).listMonitorStatus!);
    expect(result).toEqual({
      total: 3,
      totals: { up: 1, down: 2 },
      notUpTruncated: false,
      notUp: [
        { id: "m1", name: "Nightly export", type: "heartbeat", status: "down", lastCheckAt: null },
        { id: "m2", name: "Legacy TLS", type: "website", status: "down", lastCheckAt: "2026-12-04T04:01:00.000Z" },
      ],
    });
  });


});
