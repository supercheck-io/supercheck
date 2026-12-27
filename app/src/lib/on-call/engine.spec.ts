/** @jest-environment node */
import { onCallTick, stopOnCallTimer } from "./engine";

const mockTransaction = jest.fn();
jest.mock("@/utils/db", () => ({ db: { execute: jest.fn(), transaction: (...args: unknown[]) => mockTransaction(...args) } }));
jest.mock("./held", () => ({ pagingHeld: async () => null }));
jest.mock("./page-send", () => ({}));
jest.mock("./calls", () => ({ makeCalls: async () => undefined }));
jest.mock("./people", () => ({}));
jest.mock("./load-rotation", () => ({}));
jest.mock("@/lib/sre/incident-watchers", () => ({ listProjectAdmins: async () => [] }));

it("stops a released stale hold before the admin fallback", async () => {
  const due = { id: "run", incidentId: "incident", position: 1, steps: [{}], repeatCount: 0 };
  const writes: unknown[] = [];
  const query = {
    from: () => query, where: () => query, orderBy: () => query, limit: () => query, for: () => [due],
  };
  const tx = {
    select: () => query,
    execute: async () => [{ held: true, fresh: false }],
    insert: () => ({ values: (data: unknown) => writes.push(data) }),
    update: () => ({ set: (data: unknown) => ({ where: () => writes.push(data) }) }),
  };
  // The first look is for questions.
  mockTransaction.mockResolvedValueOnce(false).mockImplementationOnce((work) => work(tx));
  await onCallTick(() => void stopOnCallTimer());
  expect(writes).toMatchObject([
    { status: "stopped" },
    { status: "cancelled" },
    { kind: "page", status: "cancelled" },
    { eventData: { state: "hold_expired" } },
  ]);
});
