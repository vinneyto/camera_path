// Loopback substitute for the Next navigation transport only. The real
// ProjectCommentRoute still handles both the URL and store transitions.
import { useSyncExternalStore } from "react";

function subscribe(notify: () => void) {
  window.addEventListener("popstate", notify);
  return () => window.removeEventListener("popstate", notify);
}

export function usePathname() {
  return useSyncExternalStore(subscribe, () => location.pathname);
}

export function useParams<T>() {
  const [, , projectId, , commentId] = usePathname().split("/");
  return { projectId, commentId } as T;
}

const router = {
  push(path: string) {
    history.pushState(null, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  },
};

export function useRouter() {
  return router;
}
