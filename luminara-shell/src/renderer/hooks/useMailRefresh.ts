import { useEffect, useRef } from "react";

export function startRefresh(refresh: () => void) {
  const timer = setInterval(() => {
    if (document.visibilityState === "visible" && !document.querySelector('.mail details[open], .mail [data-sharing="true"]')) {
      refresh();
    }
  }, 300000);
  return () => clearInterval(timer);
}

export function useMailRefresh(enabled: boolean, refresh: () => void) {
  const latest = useRef(refresh);
  useEffect(() => {
    latest.current = refresh;
  }, [refresh]);
  useEffect(() => {
    if (enabled) return startRefresh(() => latest.current());
  }, [enabled]);
}
