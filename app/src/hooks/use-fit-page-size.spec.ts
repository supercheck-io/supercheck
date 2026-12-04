import { act, renderHook } from "@testing-library/react";

import { fitRows, pageSizeOptions, repaginate, useFitPageSize, useFitPagination } from "./use-fit-page-size";

describe("fitRows", () => {
  it("fits whole rows above the content below the table", () => {
    expect(fitRows({ viewportBottom: 900, bodyTop: 300, contentBelowBody: 80, rowHeight: 49 })).toBe(10);
  });

  it("clamps to a usable range", () => {
    expect(fitRows({ viewportBottom: 400, bodyTop: 380, contentBelowBody: 80, rowHeight: 49 })).toBe(5);
    expect(fitRows({ viewportBottom: 9000, bodyTop: 0, contentBelowBody: 0, rowHeight: 49 })).toBe(50);
    expect(fitRows({ viewportBottom: 900, bodyTop: 0, contentBelowBody: 0, rowHeight: 0 })).toBe(5);
  });

  it("lets a caller lower the minimum", () => {
    // Room for 3 rows of 49px: the default floor still shows 5, a minimum of 3 shows 3.
    const tight = { viewportBottom: 600, bodyTop: 380, contentBelowBody: 70, rowHeight: 49 };
    expect(fitRows(tight)).toBe(5);
    expect(fitRows({ ...tight, minRows: 3 })).toBe(3);
    expect(fitRows({ viewportBottom: 400, bodyTop: 380, contentBelowBody: 80, rowHeight: 49, minRows: 3 })).toBe(3);
    expect(fitRows({ viewportBottom: 900, bodyTop: 0, contentBelowBody: 0, rowHeight: 0, minRows: 3 })).toBe(3);
  });
});

describe("pageSizeOptions", () => {
  it("includes the fitted size once, in order", () => {
    expect(pageSizeOptions(13)).toEqual([10, 13, 25, 50, 100]);
    expect(pageSizeOptions(25)).toEqual([10, 25, 50, 100]);
  });
});

describe("repaginate", () => {
  it("keeps the first visible row on screen when the size changes", () => {
    expect(repaginate(2, 10, 25, 30)).toBe(0);
    expect(repaginate(3, 10, 5, 100)).toBe(6);
  });

  it("never points past the last page", () => {
    expect(repaginate(4, 10, 10, 12)).toBe(1);
    expect(repaginate(0, 10, 10, 0)).toBe(0);
  });
});

describe("useFitPagination", () => {
  it("starts at the fitted default and pins a size the user picks", () => {
    const { result } = renderHook(() => useFitPagination(40));
    expect(result.current.pagination).toEqual({ pageIndex: 0, pageSize: 10 });
    act(() => result.current.onPaginationChange({ pageIndex: 0, pageSize: 25 }));
    expect(result.current.pagination).toEqual({ pageIndex: 0, pageSize: 25 });
  });

  it("pages without changing the size and clamps to the last page", () => {
    const { result, rerender } = renderHook(({ rows }) => useFitPagination(rows), {
      initialProps: { rows: 40 },
    });
    act(() => result.current.onPaginationChange((old) => ({ ...old, pageIndex: 3 })));
    expect(result.current.pagination).toEqual({ pageIndex: 3, pageSize: 10 });
    rerender({ rows: 15 });
    expect(result.current.pagination.pageIndex).toBe(1);
    rerender({ rows: 40 });
    expect(result.current.pagination.pageIndex).toBe(1);
  });

  it("uses a fixed size when one is given", () => {
    const { result } = renderHook(() => useFitPagination(40, 5));
    expect(result.current.pagination.pageSize).toBe(5);
  });
});

describe("useFitPageSize layout feedback", () => {
  it("ignores the empty space of a wrapper stretched to fill the window", () => {
    const originalResizeObserver = global.ResizeObserver;
    const frames: FrameRequestCallback[] = [];
    jest.spyOn(window, "requestAnimationFrame").mockImplementation((cb: FrameRequestCallback) => frames.push(cb));
    jest.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
    global.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    const sizeFor = (fill: boolean) => {
      const { result, unmount } = renderHook(() => useFitPageSize());
      const card = document.createElement("div");
      if (fill) card.setAttribute("data-fit-fill", "");
      const body = document.createElement("tbody");
      card.appendChild(body);
      document.body.appendChild(card);
      jest.spyOn(body, "getBoundingClientRect").mockImplementation(() => ({ top: 100, bottom: 110, height: 10 }) as DOMRect);
      // The card reaches the bottom of the window however few rows render.
      jest.spyOn(card, "getBoundingClientRect").mockImplementation(() => ({ top: 0, bottom: window.innerHeight, height: window.innerHeight }) as DOMRect);
      act(() => result.current.bodyRef(body));
      act(() => frames.splice(0).forEach((cb) => cb(0)));
      const size = result.current.pageSize;
      unmount();
      card.remove();
      return size;
    };

    try {
      const expected = Math.floor((window.innerHeight - 100 - 1) / 49);
      expect(sizeFor(true)).toBe(expected);
      // Without the marker the stretched card counts as content below the table.
      expect(sizeFor(false)).toBe(5);
    } finally {
      jest.restoreAllMocks();
      global.ResizeObserver = originalResizeObserver;
    }
  });

  it("fits to the tallest rendered row so taller rows never add a page scrollbar", () => {
    const originalResizeObserver = global.ResizeObserver;
    const frames: FrameRequestCallback[] = [];
    jest.spyOn(window, "requestAnimationFrame").mockImplementation((cb: FrameRequestCallback) => frames.push(cb));
    jest.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
    global.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    const { result, unmount } = renderHook(() => useFitPageSize());
    const card = document.createElement("div");
    card.setAttribute("data-fit-fill", "");
    const body = document.createElement("tbody");
    // The first row is short; a later row has a second line, as a status cell can.
    for (const height of [49, 66]) {
      const row = document.createElement("tr");
      row.appendChild(document.createElement("td"));
      row.appendChild(document.createElement("td"));
      jest.spyOn(row, "getBoundingClientRect").mockImplementation(() => ({ top: 0, bottom: height, height }) as DOMRect);
      body.appendChild(row);
    }
    card.appendChild(body);
    document.body.appendChild(card);
    jest.spyOn(body, "getBoundingClientRect").mockImplementation(() => ({ top: 100, bottom: 110, height: 10 }) as DOMRect);
    jest.spyOn(card, "getBoundingClientRect").mockImplementation(() => ({ top: 0, bottom: window.innerHeight, height: window.innerHeight }) as DOMRect);
    act(() => result.current.bodyRef(body));
    act(() => frames.splice(0).forEach((cb) => cb(0)));
    expect(result.current.pageSize).toBe(Math.floor((window.innerHeight - 100 - 1) / 66));
    unmount();
    card.remove();
    jest.restoreAllMocks();
    global.ResizeObserver = originalResizeObserver;
  });

  it("stops resizing when the measured size flips on every frame", () => {
    const originalResizeObserver = global.ResizeObserver;
    const frames: FrameRequestCallback[] = [];
    jest.spyOn(window, "requestAnimationFrame").mockImplementation((cb: FrameRequestCallback) => frames.push(cb));
    jest.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
    let observer: (() => void) | undefined;
    global.ResizeObserver = class {
      constructor(cb: () => void) {
        observer = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    const { result } = renderHook(() => useFitPageSize());
    const body = document.createElement("tbody");
    document.body.appendChild(body);
    // Alternate the body position so each measurement fits a different number of rows.
    let top = 100;
    jest.spyOn(body, "getBoundingClientRect").mockImplementation(
      () => ({ top, bottom: top + 10, height: 10 }) as DOMRect,
    );
    act(() => result.current.bodyRef(body));

    const sizes = new Set<number>();
    for (let i = 0; i < 40; i++) {
      top = top === 100 ? 400 : 100;
      act(() => {
        observer?.();
        frames.splice(0).forEach((cb) => cb(0));
      });
      sizes.add(result.current.pageSize);
    }
    expect(sizes.size).toBeGreaterThan(1);
    const settled = result.current.pageSize;
    top = top === 100 ? 400 : 100;
    act(() => {
      observer?.();
      frames.splice(0).forEach((cb) => cb(0));
    });
    expect(result.current.pageSize).toBe(settled);
    jest.restoreAllMocks();
    global.ResizeObserver = originalResizeObserver;
  });

  it("measures again once the pause after flapping ends, without a new resize", () => {
    jest.useFakeTimers();
    const originalResizeObserver = global.ResizeObserver;
    const frames: FrameRequestCallback[] = [];
    jest.spyOn(window, "requestAnimationFrame").mockImplementation((cb: FrameRequestCallback) => frames.push(cb));
    jest.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
    let observer: (() => void) | undefined;
    global.ResizeObserver = class {
      constructor(cb: () => void) {
        observer = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    const { result } = renderHook(() => useFitPageSize());
    const body = document.createElement("tbody");
    document.body.appendChild(body);
    let top = 100;
    jest.spyOn(body, "getBoundingClientRect").mockImplementation(
      () => ({ top, bottom: top + 10, height: 10 }) as DOMRect,
    );
    act(() => result.current.bodyRef(body));
    for (let i = 0; i < 40; i++) {
      top = top === 100 ? 400 : 100;
      act(() => {
        observer?.();
        frames.splice(0).forEach((cb) => cb(0));
      });
    }
    // Latched at the smaller size; the layout then settles with room for more rows.
    top = 100;
    const latched = result.current.pageSize;
    act(() => {
      jest.advanceTimersByTime(6000);
    });
    expect(result.current.pageSize).toBeGreaterThan(latched);
    jest.useRealTimers();
    jest.restoreAllMocks();
    global.ResizeObserver = originalResizeObserver;
  });

  it("retries once per latch, so a layout that keeps flapping stays latched", () => {
    jest.useFakeTimers();
    const originalResizeObserver = global.ResizeObserver;
    const frames: FrameRequestCallback[] = [];
    jest.spyOn(window, "requestAnimationFrame").mockImplementation((cb: FrameRequestCallback) => frames.push(cb));
    jest.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
    let observer: (() => void) | undefined;
    global.ResizeObserver = class {
      constructor(cb: () => void) {
        observer = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    const timeoutSpy = jest.spyOn(global, "setTimeout");

    const { result } = renderHook(() => useFitPageSize());
    const body = document.createElement("tbody");
    document.body.appendChild(body);
    let top = 100;
    jest.spyOn(body, "getBoundingClientRect").mockImplementation(() => ({ top, bottom: top + 10, height: 10 }) as DOMRect);
    act(() => result.current.bodyRef(body));
    const flap = () => {
      for (let i = 0; i < 40; i++) {
        top = top === 100 ? 400 : 100;
        act(() => {
          observer?.();
          frames.splice(0).forEach((cb) => cb(0));
        });
      }
    };
    flap();
    act(() => {
      jest.advanceTimersByTime(6000);
    });
    flap();
    const retries = (timeoutSpy.mock.calls as unknown[][]).filter((call) => call[1] === 5050).length;
    expect(retries).toBe(1);
    jest.useRealTimers();
    jest.restoreAllMocks();
    global.ResizeObserver = originalResizeObserver;
  });
});
