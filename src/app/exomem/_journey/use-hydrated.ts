import { useSyncExternalStore } from "react";

const never = () => () => {};

/** False on the server and while React takes over its page; true from the first render elsewhere. */
export const useHydrated = () =>
  useSyncExternalStore(
    never,
    () => true,
    () => false
  );
