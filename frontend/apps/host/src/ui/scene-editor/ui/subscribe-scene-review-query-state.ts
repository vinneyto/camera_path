import type { QueryClient } from "@tanstack/react-query";

/** Synchronize the review lease on cache state, not observer bookkeeping. */
export function subscribeSceneReviewQueryState(
  client: QueryClient,
  sync: () => void,
) {
  let active = true;
  let queued = false;
  function afterRender() {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (active) sync();
    });
  }
  const unsubscribe = client.getQueryCache().subscribe((event) => {
    // useQuery can construct a query and its optimistic observer during render.
    // Those notifications must not synchronously mutate the editor store.
    if (event.type === "added") {
      if (event.query.state.data !== undefined) afterRender();
      return;
    }
    if (event.type === "removed") {
      sync();
      return;
    }
    if (event.type !== "updated") return;
    // Query.setOptions can install initialData during observer construction.
    // Actual read receipts, failures, invalidation and removal still retire
    // leases synchronously, including when a new observer has not mounted.
    if (
      event.action.type === "setState" &&
      event.action.state.data !== undefined
    ) {
      afterRender();
      return;
    }
    sync();
  });
  return () => {
    active = false;
    unsubscribe();
  };
}
