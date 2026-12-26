import { useEffect, useState } from "react";
import { AppState } from "react-native";

/** The time, read again so that "in 3 min" does not stand still. */
export function useNow(everyMs = 15_000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    // Timers stand still in the background: an old answer must not pass for a fresh one on return.
    const back = AppState.addEventListener("change", (state) => state === "active" && setNow(Date.now()));
    return () => {
      clearInterval(timer);
      back.remove();
    };
  }, [everyMs]);
  return now;
}
