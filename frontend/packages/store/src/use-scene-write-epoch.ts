"use client";
import { useSyncExternalStore } from "react";
import { useOptionalEditorStoreApi } from "./store-provider";

const noopSubscribe = () => () => {};

export function useSceneWriteEpoch() {
  const store = useOptionalEditorStoreApi();
  return useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    () => store?.getState().sceneWriteEpoch ?? 0,
    () => 0,
  );
}
