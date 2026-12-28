import { act, renderHook } from "@testing-library/react-native";

import { useSettled } from "@/lib/use-settled";

it("waits until the value stops changing, but gives the first one at once", async () => {
  jest.useFakeTimers();
  const { result, rerender } = await renderHook((value: string) => useSettled(value), { initialProps: "" });
  await rerender("m1,m2");
  expect(result.current).toBe("m1,m2");
  await act(async () => jest.advanceTimersByTime(300));
  await rerender("m1");
  await act(async () => jest.advanceTimersByTime(200));
  await rerender("m2");
  await act(async () => jest.advanceTimersByTime(200));
  expect(result.current).toBe("m1,m2");
  await act(async () => jest.advanceTimersByTime(100));
  expect(result.current).toBe("m2");
  jest.useRealTimers();
});
