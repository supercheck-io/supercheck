import { useEffect, useState } from "react";

/** The value once it stopped changing for a moment, so typing does not ask the server at each key. The first one counts at once. */
export function useSettled(value: string, wait = 300): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), wait);
    return () => clearTimeout(timer);
  }, [value, wait]);
  return settled || value;
}
