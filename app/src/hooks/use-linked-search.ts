"use client";

import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";

import { forgetFilters, keptFilters } from "@/hooks/use-kept-filters";

/**
 * The text a link asks a list to start with (`?q=`), and a key that changes with every such link.
 * Call `done` before the list is shown anew for another reason, so a search the person cleared does not come back.
 */
export function useLinkedSearch(): { text: string; key: number; done: () => void } {
  const asked = useSearchParams().get("q");
  const [seen, setSeen] = useState(asked);
  const [linked, setLinked] = useState({ text: asked ?? "", key: 0 });
  if (asked !== seen) {
    setSeen(asked);
    if (asked !== null) setLinked({ text: asked, key: linked.key + 1 });
  }
  // Once used it leaves the address, so the same link works again after the field was cleared.
  useEffect(() => {
    if (asked === null) return;
    const url = new URL(window.location.href);
    url.searchParams.delete("q");
    window.history.replaceState(keptFilters(), "", url);
  }, [asked]);
  const done = useCallback(() => {
    forgetFilters();
    setLinked(({ key }) => ({ text: "", key }));
  }, []);
  return { ...linked, done };
}
