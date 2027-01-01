import { useSyncExternalStore } from "react";

function connectionEvents(changed: () => void): () => void {
  window.addEventListener("online", changed);
  window.addEventListener("offline", changed);
  return () => {
    window.removeEventListener("online", changed);
    window.removeEventListener("offline", changed);
  };
}

/** False only while the browser itself reports no connection. */
export function useOnline(): boolean {
  return useSyncExternalStore(
    connectionEvents,
    () => navigator.onLine,
    () => true
  );
}
