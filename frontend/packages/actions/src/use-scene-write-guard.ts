"use client";
import { useOptionalEditorStoreApi } from "@camera-path/store/store-provider";
import { useSceneWriteEpoch } from "@camera-path/store/use-scene-write-epoch";
import { useCallback } from "react";

/** Bound to the rendering turn, not the turn when a retained handler is invoked. */
export function useSceneWriteGuard() {
  const store = useOptionalEditorStoreApi();
  const epoch = useSceneWriteEpoch();
  return useCallback(() => {
    const state = store?.getState();
    return !state || (!state.sceneReview && state.sceneWriteEpoch === epoch);
  }, [store, epoch]);
}
