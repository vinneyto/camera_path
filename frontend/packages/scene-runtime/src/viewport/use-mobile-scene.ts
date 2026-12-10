"use client";

import { useSyncExternalStore } from "react";

const MOBILE = "(width < 768px), (width < 1024px) and (pointer: coarse)";

function subscribe(notify: () => void) {
  if (typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia(MOBILE);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
}

export function useMobileScene() {
  return useSyncExternalStore(
    subscribe,
    () =>
      typeof window.matchMedia === "function" &&
      window.matchMedia(MOBILE).matches,
    () => false,
  );
}
