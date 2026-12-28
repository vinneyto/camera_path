"use client";

import {
  getListSceneObjectsQueryKey,
  type listSceneObjectsResponse,
} from "@camera-path/api/client/generated/client";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { SceneModelSourceCache } from "@camera-path/scene-runtime/surface/model/scene-model-source-cache";
import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useState } from "react";

export function useProjectModelSources(projectId: string) {
  const { editorSettingsAuth: session } = useAuth();
  const client = useQueryClient();
  const [scope, setScope] = useState<{
    projectId: string;
    cache: SceneModelSourceCache;
  } | null>(null);

  useLayoutEffect(() => {
    const queryKey = getListSceneObjectsQueryKey(projectId);
    let cache: SceneModelSourceCache | undefined;
    let viewer: string | null | undefined;
    let sceneReadable = false;

    function update() {
      const auth = session.read();
      const current =
        auth.kind === "editor"
          ? auth.sessionId
          : auth.kind === "guest"
            ? null
            : undefined;
      if (
        current === viewer &&
        !!cache === (sceneReadable && current !== undefined)
      )
        return;
      viewer = current;
      cache?.dispose();
      cache =
        sceneReadable && current !== undefined
          ? new SceneModelSourceCache()
          : undefined;
      setScope(cache ? { projectId, cache } : null);
    }

    function readSceneAuthority(hasNewResult: boolean) {
      const query = client.getQueryState<listSceneObjectsResponse>(queryKey);
      if (
        query?.data?.status !== 200 ||
        [query.error, query.fetchFailureReason].some(
          (reason) =>
            reason instanceof ApiError &&
            [401, 403, 404].includes(reason.status),
        )
      ) {
        sceneReadable = false;
      } else if (hasNewResult && query.status === "success") {
        sceneReadable = true;
      }
      // A transient error cannot turn a previous denial back into success.
      update();
    }

    // Both subscriptions run synchronously, including a batched A -> B -> A
    // session transition or a denial while a binary download/parse is held.
    const unsubscribeSession = session.subscribe(update);
    const unsubscribeScene = client.getQueryCache().subscribe((event) => {
      const { query, type } = event;
      if (
        (type === "updated" || type === "removed") &&
        query.queryKey.length === 1 &&
        query.queryKey[0] === queryKey[0]
      )
        readSceneAuthority(
          type === "updated" && event.action.type === "success",
        );
    });
    readSceneAuthority(true);
    return () => {
      unsubscribeScene();
      unsubscribeSession();
      cache?.dispose();
    };
  }, [client, projectId, session]);

  return scope?.projectId === projectId && !scope.cache.signal.aborted
    ? scope.cache
    : null;
}
