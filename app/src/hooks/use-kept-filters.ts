"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { useDraftScope } from "@/hooks/use-draft-scope";
import type { ColumnFiltersState, SortingState } from "@tanstack/react-table";

const KEY = "listFilters";
type Filters = { search: string; columns: ColumnFiltersState; sorting: SortingState };

/** For a `replaceState` with data of its own, which would otherwise drop the filters. */
export const keptFilters = () => ({ [KEY]: window.history.state?.[KEY] });

/** Before a list is shown anew for another reason than Back. */
export function forgetFilters() {
  if (window.history.state?.[KEY]) window.history.replaceState({ ...window.history.state, [KEY]: undefined }, "");
}

/**
 * The state of a list's filters, kept with its entry in the browser history: Back shows the list as it was left, a new
 * visit starts with `initial`. A search from a link (`initial.search`) goes before what was kept.
 */
export function useKeptFilters(enabled: boolean, initial: Filters) {
  const path = usePathname();
  const scope = useDraftScope();
  const [start] = useState<Filters>(() => {
    if (!enabled || initial.search || typeof window === "undefined") return initial;
    // While a new page renders, the entry is still that of the page before it.
    const kept = window.history.state?.[KEY];
    return kept?.path === path && kept.scope === scope ? kept : initial;
  });
  const [search, setSearch] = useState(start.search);
  const [columns, setColumns] = useState(start.columns);
  const [sorting, setSorting] = useState(start.sorting);
  useEffect(() => {
    // With the router's own state in it, so the router leaves it alone.
    if (enabled) window.history.replaceState({ ...window.history.state, [KEY]: { path, scope, search, columns, sorting } }, "");
  }, [enabled, path, scope, search, columns, sorting]);
  return { search, setSearch, columns, setColumns, sorting, setSorting };
}
