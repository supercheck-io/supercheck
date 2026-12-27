/** @jest-environment jsdom */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ projectId: "p" }) }));

import { useOffCallPreview } from "./use-on-call";

it("ends a stalled preview as an error, so the change is not blocked", async () => {
  const deadline = new AbortController();
  AbortSignal.timeout = jest.fn(() => deadline.signal);
  // Never answers by itself, as a stalled connection.
  global.fetch = jest.fn((_url, init) => new Promise((_resolve, reject) => { init?.signal?.addEventListener("abort", () => reject(new Error("timeout"))); })) as typeof fetch;
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => useOffCallPreview("m", null, true), { wrapper });
  await waitFor(() => expect(result.current.isFetching).toBe(true));
  deadline.abort();
  await waitFor(() => expect(result.current).toMatchObject({ isError: true, isFetching: false }));
  expect(AbortSignal.timeout).toHaveBeenCalledWith(10_000);
});
