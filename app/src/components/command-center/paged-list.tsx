"use client";

import { useLayoutEffect, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";

import { Button } from "@/components/ui/button";

/** Rows on a phone, where the page scrolls anyway, and before the window is measured. */
const DEFAULT_ROWS = 5;
const MIN_ROWS = 2;
const MAX_ROWS = 15;
/** The pager (h-8) and the gap above it (space-y-3). */
const PAGER_PX = 44;

/** Not `disabled`: on the first or last page the button that led there would lose the keyboard focus. */
const STEP = "h-8 w-8 p-0 aria-disabled:pointer-events-none aria-disabled:opacity-50";

/** Rows for a card that has `room` pixels for its list and pager. Without a pager when all of them fit. */
export function rowsFor(room: number, rowPx: number, count: number): number {
  if (!(rowPx > 0)) return DEFAULT_ROWS;
  if (count <= MAX_ROWS && count * rowPx <= room) return Math.max(count, 1);
  return Math.min(MAX_ROWS, Math.max(MIN_ROWS, Math.floor((room - PAGER_PX) / rowPx)));
}

/**
 * How many rows keep the page free of a scroll bar on desktop. Everything around the list is measured without the rows
 * and the pager, so the answer does not depend on how many are shown now and cannot flip back and forth.
 */
function useFitRows(count: number) {
  const [list, ref] = useState<HTMLUListElement | null>(null);
  const [fit, setFit] = useState({ rows: DEFAULT_ROWS, height: 0 });
  useLayoutEffect(() => {
    const main = list?.closest("main");
    const frame = list?.closest("[data-fit-frame]");
    const columns = list?.closest("[data-fit-columns]");
    const column = list?.closest("[data-fit-column]");
    if (!list || !main || !frame || !columns || !column) return;
    const desktop = window.matchMedia("(min-width: 1024px)");
    // The tallest row of all pages seen at this width: a page of lower rows would otherwise change the page size.
    let rowPx = 0;
    let width = 0;
    const measure = () => {
      let next = { rows: DEFAULT_ROWS, height: 0 };
      if (desktop.matches) {
        if (list.clientWidth !== width) [rowPx, width] = [0, list.clientWidth];
        rowPx = Math.max(rowPx, ...Array.from(list.children, (row) => row.getBoundingClientRect().height));
        const box = columns.getBoundingClientRect();
        const below = frame.getBoundingClientRect().bottom - box.bottom;
        const pager = list.parentElement!.querySelector("[data-fit-pager]") ? PAGER_PX : 0;
        const around = column.getBoundingClientRect().height - list.getBoundingClientRect().height - pager;
        // 1px absorbs sub-pixel heights.
        const room = main.getBoundingClientRect().bottom - (box.top + main.scrollTop) - below - around - 1;
        const rows = rowsFor(room, rowPx, count);
        // A short last page keeps the height, so the pager stays under the pointer.
        next = { rows, height: rows < count ? Math.floor(rows * rowPx) : 0 };
      }
      setFit((now) => (now.rows === next.rows && now.height === next.height ? now : next));
    };
    measure();
    let timer = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(timer);
      timer = requestAnimationFrame(measure);
    });
    for (const element of [main, frame, column]) observer.observe(element);
    return () => {
      cancelAnimationFrame(timer);
      observer.disconnect();
    };
  }, [list, count]);
  return { ref, ...fit };
}

/** A card's rows in pages that fit the window. `children`: links to the full list, beside the page controls. */
export function PagedList({ label, rows, children }: { label: string; rows: React.ReactNode[]; children?: React.ReactNode }) {
  const { ref, rows: size, height } = useFitRows(rows.length);
  // The first row on screen, so that it stays there when the window and with it the page size changes.
  const [first, setFirst] = useState(0);
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const page = Math.min(Math.floor(first / size), pages - 1);
  // The list got shorter: when it grows again, the reader stays on the page they see now.
  if (first > 0 && first >= rows.length) setFirst(page * size);
  return (
    <>
      {/* One line per text on desktop, and a border under the last row too: rows of one height are what makes the page fit. */}
      <ul ref={ref} className="[&>li]:border-b [&>li:last-child]:border-transparent max-lg:[&>li:first-child]:pt-0 max-lg:[&>li:last-child]:pb-0 lg:[&_p]:truncate" style={height ? { minHeight: height } : undefined}>
        {rows.slice(page * size, (page + 1) * size)}
      </ul>
      {pages > 1 && (
        <div data-fit-pager="" className="flex h-8 items-center justify-between gap-3 text-sm">
          <div className="flex min-w-0 gap-3">{children}</div>
          <nav aria-label={label} className="flex shrink-0 items-center gap-2">
            <span aria-live="polite" className="text-muted-foreground tabular-nums">Page {page + 1} of {pages}</span>
            <Button variant="outline" className={STEP} aria-disabled={page === 0} onClick={() => page > 0 && setFirst((page - 1) * size)}><span className="sr-only">Go to previous page</span><ChevronLeft /></Button>
            <Button variant="outline" className={STEP} aria-disabled={page === pages - 1} onClick={() => page < pages - 1 && setFirst((page + 1) * size)}><span className="sr-only">Go to next page</span><ChevronRight /></Button>
          </nav>
        </div>
      )}
    </>
  );
}
