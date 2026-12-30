import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { subscribeSceneReviewQueryState } from "./subscribe-scene-review-query-state";

it("does not synchronously retire a review while useQuery constructs or updates an observer", async () => {
  const client = new QueryClient();
  const sync = vi.fn();
  const unsubscribe = subscribeSceneReviewQueryState(client, sync);
  const observer = new QueryObserver(client, {
    queryKey: ["history", 1],
    queryFn: async () => 1,
    enabled: false,
  });
  observer.getOptimisticResult(
    client.defaultQueryOptions({
      queryKey: ["history", 2],
      queryFn: async () => 2,
      enabled: false,
    }),
  );
  observer.setOptions({
    queryKey: ["history", 1],
    queryFn: async () => 1,
    enabled: false,
    initialData: 1,
  });
  expect(sync).not.toHaveBeenCalled();
  await Promise.resolve();
  expect(sync).toHaveBeenCalledTimes(1);
  unsubscribe();
  client.clear();
});

it("synchronously handles actual receipts, invalidation and removal, and cancels a queued initial read on teardown", async () => {
  const client = new QueryClient();
  client.setQueryData(["project"], 1);
  const sync = vi.fn();
  const unsubscribe = subscribeSceneReviewQueryState(client, sync);
  client.setQueryData(["project"], 2);
  expect(sync).toHaveBeenCalledTimes(1);
  void client.invalidateQueries({ queryKey: ["project"], refetchType: "none" });
  expect(sync).toHaveBeenCalledTimes(2);
  client.removeQueries({ queryKey: ["project"] });
  expect(sync).toHaveBeenCalledTimes(3);
  new QueryObserver(client, {
    queryKey: ["new"],
    queryFn: async () => 3,
    initialData: 3,
    enabled: false,
  });
  expect(sync).toHaveBeenCalledTimes(3);
  unsubscribe();
  await Promise.resolve();
  expect(sync).toHaveBeenCalledTimes(3);
  client.clear();
});
