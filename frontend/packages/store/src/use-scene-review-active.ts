"use client";
import { useSyncExternalStore } from "react";
import { useOptionalEditorStoreApi } from "./store-provider";

const noopSubscribe = () => () => {};

export function useSceneReviewActive() {
  const store = useOptionalEditorStoreApi();
  return useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    () => !!store?.getState().sceneReview,
    () => false,
  );
}
