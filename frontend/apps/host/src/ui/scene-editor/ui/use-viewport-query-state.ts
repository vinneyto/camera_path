import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";

/** Follow one immutable cache state, including removal and errors that retain data. */
export function useViewportQueryState<T>(
  client: QueryClient,
  queryKey: QueryKey | undefined,
) {
  const cache = client.getQueryCache();
  const hash = queryKey && client.defaultQueryOptions({ queryKey }).queryHash;
  const subscribe = useCallback(
    (listener: () => void) => {
      if (hash === undefined) return () => {};
      return cache.subscribe(({ query, type }) => {
        if (
          query.queryHash === hash &&
          (type === "added" || type === "removed" || type === "updated")
        )
          listener();
      });
    },
    [cache, hash],
  );
  // QueryState is stable until the cache changes. An observer can retain
  // its previous result even after the underlying entry has been removed.
  const getSnapshot = () =>
    hash === undefined ? undefined : cache.get<T>(hash)?.state;
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
