import { useSyncExternalStore } from "react";

const mobileLayout = {
  query: "(width < 48rem)", // Tailwind's md breakpoint.
  subscribe(notify: () => void) {
    const media = window.matchMedia(mobileLayout.query);
    media.addEventListener("change", notify);
    return () => media.removeEventListener("change", notify);
  },
  getSnapshot: () => window.matchMedia(mobileLayout.query).matches,
  getServerSnapshot: () => false,
  subscribeInline: () => () => {},
};

export function useMobileCommandLayout(floatingOnMobile: boolean) {
  return useSyncExternalStore(
    floatingOnMobile ? mobileLayout.subscribe : mobileLayout.subscribeInline,
    floatingOnMobile
      ? mobileLayout.getSnapshot
      : mobileLayout.getServerSnapshot,
    mobileLayout.getServerSnapshot,
  );
}
