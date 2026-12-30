/** @jest-environment node */
import { getDataLifecycleService, setDataLifecycleInstance } from "./data-lifecycle-service";

it("is found by a second copy of the module, as in the production build", () => {
  const service = {} as Parameters<typeof setDataLifecycleInstance>[0];
  setDataLifecycleInstance(service);
  jest.isolateModules(() => {
    const copy = require("./data-lifecycle-service") as typeof import("./data-lifecycle-service");
    expect(copy.getDataLifecycleService).not.toBe(getDataLifecycleService);
    expect(copy.getDataLifecycleService()).toBe(service);
  });
});
