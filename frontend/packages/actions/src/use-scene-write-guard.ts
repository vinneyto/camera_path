"use client";
import { useOptionalEditorStoreApi } from "@camera-path/store/store-provider";
import { useSceneWriteEpoch } from "@camera-path/store/use-scene-write-epoch";
import { useCallback, useSyncExternalStore } from "react";
import { readPreviewTrajectory } from "@camera-path/store/read-preview-trajectory";

const noopSubscribe = () => () => {};

/** Bound to the rendering turn, not the turn when a retained handler is invoked. */
export function useSceneWriteGuard(scope?: "trajectory") {
  const store = useOptionalEditorStoreApi();
  const epoch = useSceneWriteEpoch();
  const trajectoryEpoch = useSyncExternalStore(
    scope === "trajectory" && store ? store.subscribe : noopSubscribe,
    () => {
      const state = store?.getState();
      return scope === "trajectory" && state && !readPreviewTrajectory(state)
        ? state.trajectoryWriteEpoch
        : undefined;
    },
    () => undefined,
  );
  return useCallback(() => {
    const state = store?.getState();
    return (
      !state ||
      (!state.sceneReview &&
        state.sceneWriteEpoch === epoch &&
        (scope !== "trajectory" ||
          (!readPreviewTrajectory(state) &&
            state.trajectoryWriteEpoch === trajectoryEpoch)))
    );
  }, [store, epoch, scope, trajectoryEpoch]);
}
