"use client";
import { useSyncExternalStore } from "react";
import { useOptionalEditorStoreApi } from "./store-provider";

const noopSubscribe = () => () => {};

export function useSceneReview() {
  const store = useOptionalEditorStoreApi();
  return useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    () => store?.getState().sceneReview ?? null,
    () => null,
  );
}
